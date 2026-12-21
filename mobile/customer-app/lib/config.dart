/// Environment configuration for the MyWorldConnect customer app.
///
/// Point [apiBaseUrl] at the platform API. For devices on the lab network use the
/// LAN address of the machine running the platform (e.g. http://192.168.8.10:3000);
/// for the hosted preview use the preview URL. Never embed secrets in the app —
/// customers only ever talk to the authorised mobile API surface (/api/mobile/*).
class AppConfig {
  static const String apiBaseUrl = String.fromEnvironment(
    'API_BASE_URL',
    defaultValue: 'http://10.0.2.2:3000', // Android emulator -> host loopback
  );

  static const String appName = 'MyWorldConnect';
  static const String appTagline = 'Connect. Access. Thrive.';
}
