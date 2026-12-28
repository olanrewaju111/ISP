/// App-wide state: customer session, home aggregate and the shared API client.
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../api/api_client.dart';

class AppState extends ChangeNotifier {
  final ApiClient api = ApiClient(null);
  static const FlutterSecureStorage _secureStorage = FlutterSecureStorage();

  bool booting = true;
  bool loggedIn = false;
  Map<String, dynamic>? home;
  String? lastError;

  Future<void> boot() async {
    final prefs = await SharedPreferences.getInstance();
    var saved = await _secureStorage.read(key: 'customer_token');
    // One-time migration from the old unencrypted preferences entry.
    if (saved == null || saved.isEmpty) {
      saved = prefs.getString('customer_token');
      if (saved != null && saved.isNotEmpty) {
        await _secureStorage.write(key: 'customer_token', value: saved);
        await prefs.remove('customer_token');
      }
    }
    if (saved != null && saved.isNotEmpty) {
      api.token = saved;
      try {
        await refreshHome();
        loggedIn = true;
      } on ApiException {
        api.token = null;
        await prefs.remove('customer_token');
        loggedIn = false;
      }
    }
    booting = false;
    notifyListeners();
  }

  Future<void> login(String email, String password) async {
    final data = await api.post('/api/mobile/auth/login', {
      'email': email,
      'password': password,
      'deviceLabel': defaultTargetPlatform == TargetPlatform.iOS
          ? 'myWorldConnect customer app (iOS)'
          : 'myWorldConnect customer app (Android)',
    }) as Map<String, dynamic>;
    await _adopt(data['token'] as String);
  }

  Future<void> _adopt(String token) async {
    api.token = token;
    await _secureStorage.write(key: 'customer_token', value: token);
    await refreshHome();
    loggedIn = true;
    notifyListeners();
  }

  Future<void> logout() async {
    try {
      await api.post('/api/mobile/auth/logout');
    } catch (_) {/* session may already be gone */}
    api.token = null;
    home = null;
    await _secureStorage.delete(key: 'customer_token');
    loggedIn = false;
    notifyListeners();
  }

  Future<void> refreshHome() async {
    home = await api.get('/api/mobile/home') as Map<String, dynamic>;
    lastError = null;
    notifyListeners();
  }

  // ---- convenience accessors used across tabs ----
  Map<String, dynamic>? get wallet => home?['wallet'] as Map<String, dynamic>?;
  List<Map<String, dynamic>> get services =>
      ((home?['services'] ?? []) as List).cast<Map<String, dynamic>>();
  List<Map<String, dynamic>> get notifications =>
      ((home?['notifications'] ?? []) as List).cast<Map<String, dynamic>>();
  List<Map<String, dynamic>> get promotions =>
      ((home?['promotions'] ?? []) as List).cast<Map<String, dynamic>>();
  Map<String, dynamic>? get customer => home?['customer'] as Map<String, dynamic>?;
  bool get serviceSelectorRequired => services.length > 1;

  /// The service the customer is currently focused on (UI-UX 6.4 service selector).
  String? selectedServiceId;
  Map<String, dynamic>? get selectedService {
    final id = selectedServiceId;
    if (id == null) return services.isNotEmpty ? services.first : null;
    for (final s in services) {
      if (s['id'] == id) return s;
    }
    return services.isNotEmpty ? services.first : null;
  }

  void selectService(String id) {
    selectedServiceId = id;
    notifyListeners();
  }
}
