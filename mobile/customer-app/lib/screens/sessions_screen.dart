import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class SessionsScreen extends StatefulWidget {
  const SessionsScreen({super.key});

  @override
  State<SessionsScreen> createState() => _SessionsScreenState();
}

class _SessionsScreenState extends State<SessionsScreen> {
  List<Map<String, dynamic>> sessions = [];
  int cap = 8;
  bool loading = true;
  bool revokingOthers = false;
  String? revokingSessionId;
  String? error;

  ApiClient _api() => ApiClient(context.read<AppState>().api.token);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; error = null; });
    try {
      final data = await _api().get('/api/mobile/auth/sessions') as Map<String, dynamic>;
      if (!mounted) return;
      setState(() {
        cap = data['cap'] as int? ?? 8;
        sessions = ((data['sessions'] ?? []) as List)
            .whereType<Map>()
            .map((row) => Map<String, dynamic>.from(row))
            .toList();
        loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() { loading = false; error = e.toString(); });
    }
  }

  String _date(Object? value) {
    if (value is! String) return 'Unknown';
    final parsed = DateTime.tryParse(value);
    if (parsed == null) return 'Unknown';
    return DateFormat('MMM d, yyyy · h:mm a').format(parsed.toLocal());
  }

  Future<bool> _confirm({required String title, required String message, required String action}) async {
    return await showDialog<bool>(
          context: context,
          builder: (dialogContext) => AlertDialog(
            title: Text(title),
            content: Text(message),
            actions: [
              TextButton(onPressed: () => Navigator.of(dialogContext).pop(false), child: const Text('Cancel')),
              FilledButton(
                style: FilledButton.styleFrom(backgroundColor: const Color(0xFFDC2626)),
                onPressed: () => Navigator.of(dialogContext).pop(true),
                child: Text(action),
              ),
            ],
          ),
        ) ??
        false;
  }

  Future<void> _revokeOne(Map<String, dynamic> session) async {
    final id = session['id'] as String? ?? '';
    if (id.isEmpty || session['current'] == true) return;
    final confirmed = await _confirm(
      title: 'Remove this device?',
      message: 'This device will be signed out. Its owner will need to sign in again.',
      action: 'Remove device',
    );
    if (!confirmed || !mounted) return;
    setState(() { revokingSessionId = id; });
    try {
      await _api().post('/api/mobile/auth/sessions', {'action': 'REVOKE_ONE', 'sessionId': id});
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Device session revoked')));
      await _load();
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { revokingSessionId = null; });
    }
  }

  Future<void> _revokeOthers() async {
    final otherCount = sessions.where((session) => session['current'] != true).length;
    if (otherCount == 0) return;
    final confirmed = await _confirm(
      title: 'Sign out other devices?',
      message: 'This will revoke $otherCount other active session(s). This device stays signed in.',
      action: 'Sign out others',
    );
    if (!confirmed || !mounted) return;
    setState(() { revokingOthers = true; });
    try {
      final result = await _api().post('/api/mobile/auth/sessions', {'action': 'REVOKE_OTHERS'}) as Map<String, dynamic>;
      if (!mounted) return;
      final revoked = result['revoked'] as int? ?? 0;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(revoked == 0 ? 'No other sessions to revoke' : '$revoked device session(s) revoked')),
      );
      await _load();
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { revokingOthers = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final others = sessions.where((session) => session['current'] != true).length;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Signed-in devices'),
        actions: [IconButton(onPressed: loading ? null : _load, icon: const Icon(Icons.refresh), tooltip: 'Refresh')],
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Card(
              color: const Color(0xFFF0FDF4),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${sessions.length} of $cap active sessions', style: const TextStyle(fontWeight: FontWeight.w800)),
                  const SizedBox(height: 4),
                  const Text('Review devices signed in to your account. Remove any device you no longer use.',
                      style: TextStyle(fontSize: 12)),
                  const SizedBox(height: 10),
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton.icon(
                      onPressed: loading || revokingOthers || others == 0 ? null : _revokeOthers,
                      icon: revokingOthers
                          ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Icon(Icons.devices_other),
                      label: const Text('Sign out all other devices'),
                    ),
                  ),
                ]),
              ),
            ),
            if (loading)
              const Padding(padding: EdgeInsets.all(30), child: Center(child: CircularProgressIndicator()))
            else if (error != null)
              Card(
                child: ListTile(
                  leading: const Icon(Icons.error_outline, color: Color(0xFFDC2626)),
                  title: const Text('Could not load device sessions'),
                  subtitle: Text(error!, maxLines: 2, overflow: TextOverflow.ellipsis),
                  trailing: TextButton(onPressed: _load, child: const Text('Retry')),
                ),
              )
            else if (sessions.isEmpty)
              emptyState('No active sessions', 'Sign in again to create a device session.')
            else
              ...sessions.map((session) {
                final current = session['current'] == true;
                final id = session['id'] as String? ?? '';
                final label = (session['deviceLabel'] as String?)?.trim();
                final ip = (session['ipAddress'] as String?)?.trim();
                return Card(
                  margin: const EdgeInsets.only(top: 8),
                  child: ListTile(
                    leading: CircleAvatar(
                      backgroundColor: current ? const Color(0xFFDCFCE7) : const Color(0xFFF1F5F9),
                      child: Icon(current ? Icons.phone_android : Icons.devices, color: current ? const Color(0xFF047857) : Colors.blueGrey),
                    ),
                    title: Row(children: [
                      Expanded(child: Text(label?.isNotEmpty == true ? label! : 'Unknown device', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13))),
                      if (current)
                        const Chip(
                          label: Text('This device', style: TextStyle(fontSize: 10)),
                          visualDensity: VisualDensity.compact,
                          padding: EdgeInsets.zero,
                        ),
                    ]),
                    subtitle: Padding(
                      padding: const EdgeInsets.only(top: 4),
                      child: Text(
                        'IP: ${ip?.isNotEmpty == true ? ip : 'Unavailable'}\nSigned in: ${_date(session['createdAt'])}\nExpires: ${_date(session['expiresAt'])}',
                        style: const TextStyle(fontSize: 11, height: 1.5),
                      ),
                    ),
                    trailing: current
                        ? null
                        : IconButton(
                            tooltip: 'Revoke device',
                            onPressed: revokingOthers || revokingSessionId == id ? null : () => _revokeOne(session),
                            icon: revokingSessionId == id
                                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                                : const Icon(Icons.logout, color: Color(0xFFDC2626)),
                          ),
                  ),
                );
              }),
          ],
        ),
      ),
    );
  }
}
