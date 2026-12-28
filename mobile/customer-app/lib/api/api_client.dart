/// Typed access to the platform API with the uniform {ok, data|error} envelope.
/// The token is a customer session token (CustomerSession); all endpoints are
/// under /api/mobile/* and enforce own-records access server-side (FR-CUS-010).
import 'dart:convert';
import 'package:http/http.dart' as http;
import '../config.dart';

class ApiException implements Exception {
  final String code;
  final String message;
  final int status;
  ApiException(this.code, this.message, this.status);
  @override
  String toString() => message;
}

class ApiClient {
  ApiClient(this._token);

  String? _token;
  String? get token => _token;
  set token(String? value) => _token = value;

  Uri _uri(String path, [Map<String, String>? query]) =>
      Uri.parse('${AppConfig.apiBaseUrl}$path').replace(queryParameters: query);

  Map<String, String> _headers() => {
        'Content-Type': 'application/json',
        if (_token != null) 'Authorization': 'Bearer $_token',
      };

  Future<dynamic> get(String path, [Map<String, String>? query]) async {
    final res = await http.get(_uri(path, query), headers: _headers()).timeout(const Duration(seconds: 20));
    return _unwrap(res);
  }

  Future<dynamic> post(String path, [Map<String, dynamic>? body]) async {
    final res = await http.post(_uri(path), headers: _headers(), body: jsonEncode(body ?? {})).timeout(const Duration(seconds: 25));
    return _unwrap(res);
  }

  dynamic _unwrap(http.Response res) {
    Map<String, dynamic> payload;
    try {
      payload = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {
      throw ApiException('BAD_RESPONSE', 'Unexpected server response (${res.statusCode})', res.statusCode);
    }
    if (payload['ok'] == true) return payload['data'];
    final err = (payload['error'] ?? {}) as Map<String, dynamic>;
    throw ApiException(
      err['code'] as String? ?? 'ERROR',
      err['message'] as String? ?? 'Request failed',
      res.statusCode,
    );
  }
}
