/// Notifications (UI-UX §6.2/6.4): in-app notifications with mark-as-read.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class NotificationsScreen extends StatefulWidget {
  const NotificationsScreen({super.key});

  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  Map<String, dynamic>? data;
  bool loading = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; });
    try {
      final token = context.read<AppState>().api.token;
      final d = await ApiClient(token).get('/api/mobile/notifications') as Map<String, dynamic>;
      setState(() { data = d; loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  Future<void> _markAllRead() async {
    try {
      final token = context.read<AppState>().api.token;
      await ApiClient(token).post('/api/mobile/notifications', {});
      await _load();
      try { await context.read<AppState>().refreshHome(); } catch (_) {}
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final items = ((data?['notifications'] ?? []) as List).cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(
        title: Text('Notifications${(data?['unread'] as num?) != null && (data!['unread'] as num) > 0 ? ' (${data!['unread']})' : ''}'),
        actions: [
          TextButton(onPressed: _markAllRead, child: const Text('Mark all read')),
        ],
      ),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : RefreshIndicator(
              onRefresh: _load,
              child: items.isEmpty
                  ? ListView(children: [const SizedBox(height: 120), emptyState('All caught up', 'Notifications about your services and payments will appear here.')])
                  : ListView.separated(
                      padding: const EdgeInsets.all(16),
                      itemCount: items.length,
                      separatorBuilder: (_, __) => const SizedBox(height: 8),
                      itemBuilder: (_, i) {
                        final n = items[i];
                        final unread = n['readAt'] == null;
                        return Card(
                          color: unread ? const Color(0xFFF0FDF4) : Colors.white,
                          child: ListTile(
                            leading: Icon(
                              unread ? Icons.circle : Icons.circle_outlined,
                              size: 10,
                              color: unread ? const Color(0xFF059669) : Colors.grey,
                            ),
                            title: Text(n['title'] as String, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
                            subtitle: Text('${n['body']}\n${_fmt(n['createdAt'])}', style: const TextStyle(fontSize: 12)),
                            isThreeLine: true,
                          ),
                        );
                      },
                    ),
            ),
    );
  }

  String _fmt(dynamic iso) {
    final t = DateTime.tryParse(iso as String? ?? '');
    if (t == null) return '-';
    return '${t.day}/${t.month}/${t.year} ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
  }
}
