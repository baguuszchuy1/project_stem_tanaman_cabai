#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <Wire.h>
#include <DHT.h>
#include <LiquidCrystal_I2C.h>
#include <ArduinoJson.h>
#include <PubSubClient.h>
#include "secrets.h"

// ------------------------- Konfigurasi Pin & Batas -------------------------
constexpr uint8_t SOIL_PIN = 34;
constexpr uint8_t DHT_PIN = 4;
constexpr uint8_t RELAY_PIN = 26;
constexpr uint8_t LCD_SDA_PIN = 21;
constexpr uint8_t LCD_SCL_PIN = 22;
constexpr uint8_t RELAY_ACTIVE_LEVEL = LOW; 

constexpr int SOIL_DRY = 3200;
constexpr int SOIL_WET = 1500;
constexpr int SOIL_PUMP_ON = 30;  // Pompa otomatis ON saat tanah <= 30%
constexpr int SOIL_PUMP_OFF = 40; // Pompa otomatis OFF saat tanah >= 40%

// ------------------------- Konfigurasi MQTT -------------------------
const char* MQTT_BROKER = "broker.emqx.io";
constexpr uint16_t MQTT_PORT = 1883; // TCP murni tanpa SSL agar ESP32 super ringan
const char* TOPIC_DEVICE  = "aguscuy/irrigation/device";
const char* TOPIC_CONTROL = "aguscuy/irrigation/control";

// ------------------------- Interval Waktu -------------------------
constexpr uint32_t SENSOR_INTERVAL_MS = 2000;
constexpr uint32_t TELEMETRY_INTERVAL_MS = 3000;
constexpr uint32_t LCD_INTERVAL_MS = 1000;
constexpr uint32_t MANUAL_MAX_ON_MS = 10UL * 60UL * 1000UL;

DHT dht(DHT_PIN, DHT11);
LiquidCrystal_I2C lcd(0x27, 16, 2);
WebServer localServer(80);
WiFiClient espClient;
PubSubClient mqtt(espClient);

int soilRaw = 0;
int soilPercent = 0;
float temperature = NAN;
float humidity = NAN;
bool pumpOn = false;
String controlMode = "auto";
bool pumpCommandOn = false;
bool manualSafetyLock = false;
bool hasReceivedRetainedControl = false;
bool needImmediatePublish = false;

unsigned long manualPumpStartedMs = 0;
unsigned long lastSensorMs = 0;
unsigned long lastTelemetryMs = 0;
unsigned long lastLcdMs = 0;
unsigned long lastMqttRetryMs = 0;
bool wifiWasConnected = false;

// ------------------------- Deklarasi Fungsi -------------------------
void readSensors();
void updatePump(unsigned long now);
void setPump(bool on);
void publishTelemetry();
void publishControlState();
void mqttCallback(char* topic, byte* payload, unsigned int length);
void maintainConnectivity(unsigned long now);
void updateLcd();
void serveLocalData();

void setup() {
  Serial.begin(115200);

  pinMode(RELAY_PIN, INPUT);
  
  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);
  dht.begin();

  Wire.begin(LCD_SDA_PIN, LCD_SCL_PIN);
  Wire.setClock(50000);
  lcd.init();
  lcd.backlight();
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("Smart Irrigation");
  lcd.setCursor(0, 1);
  lcd.print("Mode: MQTT Fast");

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  WiFi.setTxPower(WIFI_POWER_15dBm); 

  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(30);
  mqtt.setCallback(mqttCallback);

  localServer.on("/data", HTTP_GET, serveLocalData);
  localServer.begin();

  readSensors();
  Serial.println(F("ESP32 MQTT Siap!"));
}

void loop() {
  const unsigned long now = millis();

  maintainConnectivity(now);
  mqtt.loop();
  localServer.handleClient();

  if (now - lastSensorMs >= SENSOR_INTERVAL_MS) {
    lastSensorMs = now;
    readSensors();
  }

  updatePump(now);

  if (now - lastLcdMs >= LCD_INTERVAL_MS) {
    lastLcdMs = now;
    updateLcd();
  }

  if (needImmediatePublish || (now - lastTelemetryMs >= TELEMETRY_INTERVAL_MS)) {
    needImmediatePublish = false;
    lastTelemetryMs = now;
    publishTelemetry();
  }
}

void readSensors() {
  soilRaw = analogRead(SOIL_PIN);
  soilPercent = constrain(map(soilRaw, SOIL_DRY, SOIL_WET, 0, 100), 0, 100);

  const float newTemp = dht.readTemperature();
  const float newHum = dht.readHumidity();
  temperature = isnan(newTemp) ? NAN : newTemp;
  humidity = isnan(newHum) ? NAN : newHum;
}

void setPump(bool on) {
  if (pumpOn == on) return;
  pumpOn = on;
  delay(10);
  if (on) {
    pinMode(RELAY_PIN, OUTPUT);
    digitalWrite(RELAY_PIN, LOW);
  } else {
    pinMode(RELAY_PIN, INPUT);
  }
  Serial.printf("Pompa Fisik: %s (Free RAM: %u bytes)\n", on ? "ON" : "OFF", ESP.getFreeHeap());
  needImmediatePublish = true;

  delay(150);
  Wire.begin(LCD_SDA_PIN, LCD_SCL_PIN);
  Wire.setClock(50000);
  lcd.init();
  lcd.backlight();
  updateLcd();
}

void updatePump(unsigned long now) {
  // Tunggu sebentar saat baru konek agar sempat menerima retained message mode terakhir dari MQTT
  if (!hasReceivedRetainedControl && mqtt.connected() && now < 5000) return;

  if (controlMode == "manual") {
    if (pumpCommandOn && !manualSafetyLock) {
      if (manualPumpStartedMs == 0) manualPumpStartedMs = now;
      if (now > manualPumpStartedMs && (now - manualPumpStartedMs >= MANUAL_MAX_ON_MS)) {
        // Fail-safe 10 menit
        manualSafetyLock = true;
        pumpCommandOn = false;
        manualPumpStartedMs = 0;
        setPump(false);
        publishControlState();
        Serial.println(F("FAIL-SAFE: 10 menit tercapai, pompa dimatikan."));
        return;
      }
      setPump(true);
    } else {
      manualPumpStartedMs = 0;
      setPump(false);
    }
    return;
  }

  // Mode Otomatis: Histeresis ON <= 30%, OFF >= 55%
  manualPumpStartedMs = 0;
  if (soilPercent <= SOIL_PUMP_ON) setPump(true);
  else if (soilPercent >= SOIL_PUMP_OFF) setPump(false);
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg;
  msg.reserve(length);
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  Serial.printf("MQTT Masuk [%s]: %s\n", topic, msg.c_str());

  JsonDocument doc;
  if (deserializeJson(doc, msg)) {
    Serial.println(F("Gagal parse JSON MQTT!"));
    return;
  }

  if (doc["mode"].is<const char*>()) {
    String m = doc["mode"].as<const char*>();
    if (m == "auto" || m == "manual") controlMode = m;
  }

  if (doc["pumpCommand"].is<const char*>()) {
    String cmd = doc["pumpCommand"].as<const char*>();
    pumpCommandOn = (cmd == "on");
    manualSafetyLock = false;
    manualPumpStartedMs = pumpCommandOn ? millis() : 0;
  }

  hasReceivedRetainedControl = true;
  updatePump(millis());
  needImmediatePublish = true;
}

void maintainConnectivity(unsigned long now) {
  if (WiFi.status() != WL_CONNECTED) {
    wifiWasConnected = false;
    return;
  }

  if (!wifiWasConnected) {
    wifiWasConnected = true;
    Serial.printf("WiFi Terhubung! IP: %s, RSSI: %d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  }

  if (!mqtt.connected() && (now - lastMqttRetryMs >= 3000)) {
    lastMqttRetryMs = now;
    String clientId = "esp32-aguscuy-" + String(random(1000, 9999));
    if (mqtt.connect(clientId.c_str())) {
      Serial.println(F("MQTT Terhubung ke broker.emqx.io!"));
      mqtt.subscribe(TOPIC_CONTROL);
      publishTelemetry();
    }
  }
}

String makePayloadJson() {
  JsonDocument doc;
  doc["soil"] = soilPercent;
  doc["soilRaw"] = soilRaw;
  if (isnan(temperature)) doc["temperature"] = nullptr;
  else doc["temperature"] = temperature;
  if (isnan(humidity)) doc["humidity"] = nullptr;
  else doc["humidity"] = humidity;
  doc["pump"] = pumpOn;
  doc["mode"] = controlMode;
  doc["wifiRssi"] = WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0;
  doc["uptime"] = millis() / 1000UL;

  String json;
  serializeJson(doc, json);
  return json;
}

void publishTelemetry() {
  if (!mqtt.connected()) return;
  String json = makePayloadJson();
  // Retained = true agar saat web baru dibuka langsung dapat data terakhir tanpa menunggu
  mqtt.publish(TOPIC_DEVICE, json.c_str(), false);
}

void publishControlState() {
  if (!mqtt.connected()) return;
  JsonDocument doc;
  doc["mode"] = controlMode;
  doc["pumpCommand"] = pumpCommandOn ? "on" : "off";
  String json;
  serializeJson(doc, json);
  mqtt.publish(TOPIC_CONTROL, json.c_str(), true);
}

void updateLcd() {
  if (pumpOn) {
    lcd.init();
    lcd.backlight();
  }
  
  String line1 = "Soil:" + String(soilPercent) + "% P:";
  line1 += pumpOn ? "ON" : "OFF";

  String line2;
  if (WiFi.status() != WL_CONNECTED) line2 = "WiFi:OFF ";
  else if (!mqtt.connected()) line2 = "MQTT:WAIT ";
  else line2 = "MQTT:OK ";
  line2 += controlMode == "manual" ? "MAN" : "AUTO";

  while (line1.length() < 16) line1 += ' ';
  while (line2.length() < 16) line2 += ' ';
  lcd.setCursor(0, 0);
  lcd.print(line1.substring(0, 16));
  lcd.setCursor(0, 1);
  lcd.print(line2.substring(0, 16));
}

void serveLocalData() {
  localServer.sendHeader("Access-Control-Allow-Origin", "*");
  localServer.send(200, "application/json", makePayloadJson());
}