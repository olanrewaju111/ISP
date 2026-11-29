/// Support (UI-UX §6.14): create a ticket with category, describe the issue,
/// view ticket status, respond to support, review resolution.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class SupportScreen extends StatefulWidget {
  const SupportScreen({super.key});

  @override
  State<SupportScreen> createState() => _SupportScreenState();
}

class _SupportScreenState extends State<SupportScreen> {
  List<Map<String, dynamic>> tickets = [];
  bool loading = true;

  static const categories = ['CONNECTIVITY', 'BILLING', 'ACCOUNT', 'INSTALLATION', 'COMPLAINT', 'OTHER'];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; });
    try {
      final token = context.read<AppState>().api.token;
      final d = await ApiClient(token).get('/api/mobile/support') as Map<String, dynamic>;
      setState(() { tickets = (d['tickets'] as List).cast<Map<String, dynamic>>(); loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  Future<void> _openCreate() async {
    final subject = TextEditingController();
    final description = TextEditingController();
    var category = 'CONNECTIVITY';
    final created = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (ctx) => Padding(
        padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(ctx).viewInsets.bottom + 20),
        child: StatefulBuilder(
          builder: (ctx, setSheet) => Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Text('New support ticket', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800)),
              const SizedBox(height: 12),
              TextField(controller: subject, decoration: const InputDecoration(hintText: 'Subject')),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                value: category,
                items: categories.map((c) => DropdownMenuItem(value: c, child: Text(c.toLowerCase()))).toList(),
                onChanged: (v) => setSheet(() { category = v ?? 'OTHER'; }),
                decoration: const InputDecoration(hintText: 'Category'),
              ),
              const SizedBox(height: 10),
              TextField(controller: description, maxLines: 4,
                  decoration: const InputDecoration(hintText: 'Describe the issue')),
              const SizedBox(height: 14),
              FilledButton(
                onPressed: () async {
                  try {
                    final token = context.read<AppState>().api.token;
                    await ApiClient(token).post('/api/mobile/support', {
                      'subject': subject.text.trim(),
                      'category': category,
                      'description': description.text.trim(),
                    });
                    if (ctx.mounted) Navigator.of(ctx).pop(true);
                  } catch (e) {
                    if (ctx.mounted) showError(ctx, e);
                  }
                },
                child: const Text('Submit ticket'),
              ),
            ],
          ),
        ),
      ),
    );
    if (created == true) await _load();
  }

  Future<void> _openThread(Map<String, dynamic> ticket) async {
    final token = context.read<AppState>().api.token;
    await Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => SupportThreadScreen(ticketId: ticket['id'] as String, token: token),
    ));
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Support')),
      floatingActionButton: FloatingActionButton.extended(
        backgroundColor: const Color(0xFF059669),
        onPressed: _openCreate,
        icon: const Icon(Icons.add),
        label: const Text('New ticket'),
      ),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : RefreshIndicator(
              onRefresh: _load,
              child: tickets.isEmpty
                  ? ListView(children: [const SizedBox(height: 120), emptyState('No tickets', 'Raise a ticket and our team will respond.')])
                  : ListView.separated(
                      padding: const EdgeInsets.all(16),
                      itemCount: tickets.length,
                      separatorBuilder: (_, __) => const SizedBox(height: 8),
                      itemBuilder: (_, i) {
                        final t = tickets[i];
                        return Card(
                          child: ListTile(
                            onTap: () => _openThread(t),
                            title: Text(t['subject'] as String, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
                            subtitle: Text('${t['reference']} · ${t['category'].toString().toLowerCase()} · ${_fmt(t['createdAt'])}',
                                style: const TextStyle(fontSize: 11)),
                            trailing: statusChip(t['status'] as String),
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
    return '${t.day}/${t.month}/${t.year}';
  }
}

class SupportThreadScreen extends StatefulWidget {
  const SupportThreadScreen({super.key, required this.ticketId, required this.token});
  final String ticketId;
  final String? token;

  @override
  State<SupportThreadScreen> createState() => _SupportThreadScreenState();
}

class _SupportThreadScreenState extends State<SupportThreadScreen> {
  Map<String, dynamic>? data;
  final _reply = TextEditingController();
  bool loading = true;
  bool sending = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; });
    try {
      final d = await ApiClient(widget.token).get('/api/mobile/support/${widget.ticketId}') as Map<String, dynamic>;
      setState(() { data = d; loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  Future<void> _send() async {
    if (_reply.text.trim().isEmpty) return;
    setState(() { sending = true; });
    try {
      await ApiClient(widget.token).post('/api/mobile/support/${widget.ticketId}', {'body': _reply.text.trim()});
      _reply.clear();
      await _load();
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { sending = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final ticket = data?['ticket'] as Map<String, dynamic>?;
    final messages = ((data?['messages'] ?? []) as List).cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(title: Text(ticket?['reference'] as String? ?? 'Ticket')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : Column(
              children: [
                Container(
                  padding: const EdgeInsets.all(14),
                  color: const Color(0xFFF8FAFC),
                  child: Row(children: [
                    Expanded(child: Text(ticket?['subject'] as String, style: const TextStyle(fontWeight: FontWeight.w700))),
                    statusChip(ticket?['status'] as String),
                  ]),
                ),
                Expanded(
                  child: ListView(
                    padding: const EdgeInsets.all(16),
                    children: messages.map((m) {
                      final mine = m['authorType'] == 'CUSTOMER';
                      return Align(
                        alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
                        child: Container(
                          margin: const EdgeInsets.symmetric(vertical: 6),
                          padding: const EdgeInsets.all(12),
                          constraints: const BoxConstraints(maxWidth: 280),
                          decoration: BoxDecoration(
                            color: mine ? const Color(0xFF059669) : Colors.white,
                            borderRadius: BorderRadius.circular(14),
                            border: Border.all(color: Colors.grey.shade200),
                          ),
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            Text(m['body'] as String,
                                style: TextStyle(color: mine ? Colors.white : Colors.black87, fontSize: 13)),
                            const SizedBox(height: 4),
                            Text('${m['authorName']} · ${_fmt(m['createdAt'])}',
                                style: TextStyle(color: mine ? Colors.white70 : Colors.grey, fontSize: 10)),
                          ]),
                        ),
                      );
                    }).toList(),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Row(children: [
                    Expanded(
                      child: TextField(controller: _reply, decoration: const InputDecoration(hintText: 'Reply to support')),
                    ),
                    IconButton(
                      onPressed: sending ? null : _send,
                      icon: const Icon(Icons.send, color: Color(0xFF059669)),
                    ),
                  ]),
                ),
              ],
            ),
    );
  }

  String _fmt(dynamic iso) {
    final t = DateTime.tryParse(iso as String? ?? '');
    if (t == null) return '-';
    return '${t.day}/${t.month}/${t.year} ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
  }
}
