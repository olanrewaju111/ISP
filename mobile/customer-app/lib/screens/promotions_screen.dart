/// Promotions (UI-UX §6.12): eligible promotions and my entitlements.
/// Promotional balances are visually distinct from paid entitlements.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class PromotionsScreen extends StatefulWidget {
  const PromotionsScreen({super.key});

  @override
  State<PromotionsScreen> createState() => _PromotionsScreenState();
}

class _PromotionsScreenState extends State<PromotionsScreen> {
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
      final d = await ApiClient(token).get('/api/mobile/promotions') as Map<String, dynamic>;
      setState(() { data = d; loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final mine = ((data?['myEntitlements'] ?? []) as List).cast<Map<String, dynamic>>();
    final eligible = ((data?['eligiblePromotions'] ?? []) as List).cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(title: const Text('Promotions')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : RefreshIndicator(
              onRefresh: _load,
              child: ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  sectionHeader(context, 'My promotional balances'),
                  if (mine.isEmpty) Text('No promotional balances yet.', style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
                  ...mine.map((e) => Card(
                        color: const Color(0xFFF0FDF4),
                        child: ListTile(
                          leading: const Icon(Icons.redeem, color: Color(0xFF059669)),
                          title: Text(e['promotion'] as String),
                          subtitle: Text(
                              '${e['dataMbGranted']} MB granted · ${e['dataMbUsed']} MB used${e['expiresAt'] != null ? ' · expires ${_fmt(e['expiresAt'])}' : ''}',
                              style: const TextStyle(fontSize: 12)),
                          trailing: statusChip(e['status'] as String),
                        ),
                      )),
                  sectionHeader(context, 'Available promotions'),
                  if (eligible.isEmpty) Text('Nothing available right now.', style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
                  ...eligible.map((p) => Card(
                        child: ListTile(
                          leading: const Icon(Icons.local_offer_outlined, color: Color(0xFFD97706)),
                          title: Text(p['name'] as String),
                          subtitle: Text('${p['description'] ?? ''}\nEnds ${_fmt(p['endsAt'])}\n${p['conditions']}',
                              style: const TextStyle(fontSize: 11)),
                          isThreeLine: true,
                        ),
                      )),
                ],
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
