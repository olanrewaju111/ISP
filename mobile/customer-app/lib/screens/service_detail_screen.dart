/// Service detail (UI-UX §6.5): service information, subscription, usage,
/// sessions where available, FUP status, payment history, support entry.
/// Includes the auto-renewal control (UI-UX §6.9) and usage/FUP screens (§6.10/6.11).
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import 'support_screen.dart';
import 'usage_screen.dart';

class ServiceDetailScreen extends StatefulWidget {
  const ServiceDetailScreen({super.key, required this.serviceId});
  final String serviceId;

  @override
  State<ServiceDetailScreen> createState() => _ServiceDetailScreenState();
}

class _ServiceDetailScreenState extends State<ServiceDetailScreen> {
  Map<String, dynamic>? data;
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; error = null; });
    try {
      final token = context.read<AppState>().api.token;
      final d = await ApiClient(token).get('/api/mobile/services/${widget.serviceId}') as Map<String, dynamic>;
      setState(() { data = d; loading = false; });
    } catch (e) {
      setState(() { error = e.toString(); loading = false; });
    }
  }

  Future<void> _toggleAutoRenew(Map<String, dynamic> sub) async {
    final target = !(sub['autoRenew'] as bool);
    // UI-UX 6.9: consequential change requires explicit confirmation
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(target ? 'Enable auto-renewal?' : 'Disable auto-renewal?'),
        content: Text(
          target
              ? 'Renewals will debit your wallet the full plan amount on the renewal date. If funds are insufficient, nothing is debited and you are notified.'
              : 'Your plan will expire on its renewal date without an automatic renewal.',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('Confirm')),
        ],
      ),
    );
    if (confirmed != true) return;
    try {
      final token = context.read<AppState>().api.token;
      final res = await ApiClient(token).post('/api/mobile/subscriptions/${sub['id']}/auto-renew', {'enabled': target}) as Map<String, dynamic>;
      final ex = res['explanation'] as Map<String, dynamic>;
      if (mounted) {
        showInfo(context, 'Auto-renewal ${target ? 'enabled' : 'disabled'} · amount ${ex['renewalAmountNaira']} each cycle');
        await _load();
        await context.read<AppState>().refreshHome();
      }
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    final service = data?['service'] as Map<String, dynamic>?;
    final sub = service?['activeSubscription'] as Map<String, dynamic>?;
    final sessions = ((data?['sessions'] ?? []) as List).cast<Map<String, dynamic>>();
    final payments = ((data?['payments'] ?? []) as List).cast<Map<String, dynamic>>();

    return Scaffold(
      appBar: AppBar(title: Text(service?['name'] as String? ?? 'Service')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : error != null
              ? Center(child: Text(error!))
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      Card(
                        child: Padding(
                          padding: const EdgeInsets.all(16),
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            Row(children: [
                              Expanded(child: Text(service?['name'] as String,
                                  style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800))),
                              statusChip(service?['status'] as String),
                            ]),
                            const SizedBox(height: 4),
                            Text('${service?['code']} · ${service?['type']} · ${service?['location']}',
                                style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
                            Text('Network identity: ${service?['networkIdentity']}',
                                style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
                          ]),
                        ),
                      ),
                      if (sub != null) ...[
                        sectionHeader(context, 'Subscription'),
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(16),
                            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                              Row(children: [
                                Expanded(child: Text(sub['product'] as String,
                                    style: const TextStyle(fontWeight: FontWeight.w700))),
                                statusChip(sub['status'] as String),
                              ]),
                              const SizedBox(height: 6),
                              Text('${sub['reference']} · expires ${_fmt(sub['expiryTime'])} (${sub['daysRemaining']} days)',
                                  style: TextStyle(color: Colors.grey.shade700, fontSize: 13)),
                              const SizedBox(height: 10),
                              Row(children: [
                                Text('Auto-renewal',
                                    style: TextStyle(color: Colors.grey.shade700, fontSize: 13)),
                                const Spacer(),
                                Switch(
                                  value: sub['autoRenew'] as bool,
                                  onChanged: (_) => _toggleAutoRenew(sub),
                                ),
                              ]),
                              TextButton(
                                onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                                  builder: (_) => UsageScreen(serviceId: widget.serviceId),
                                )),
                                child: Text('Usage & FUP status (${sub['usedMb']} MB used)',
                                    style: const TextStyle(color: Color(0xFF059669))),
                              ),
                            ]),
                          ),
                        ),
                      ] else
                        Card(
                          child: ListTile(
                            leading: const Icon(Icons.info_outline),
                            title: const Text('No active package'),
                            subtitle: const Text('Buy internet to activate this service.'),
                          ),
                        ),
                      sectionHeader(context, 'Recent sessions',
                          actionLabel: null, onAction: null),
                      if (sessions.isEmpty)
                        Text('No sessions recorded on this service yet.',
                            style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
                      ...sessions.take(5).map((s) => Card(
                            child: ListTile(
                              dense: true,
                              leading: Icon(Icons.circle, size: 10, color: statusColor(s['status'] as String)),
                              title: Text('${s['inputMb'] + s['outputMb']} MB · ${s['sessionTimeSec'] ~/ 60} min',
                                  style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                              subtitle: Text('IP ${s['framedIp'] ?? '-'} · started ${_fmt(s['startedAt'])}\n${s['accountingDelayNote']}',
                                  style: const TextStyle(fontSize: 11)),
                              isThreeLine: true,
                            ),
                          )),
                      sectionHeader(context, 'Payments'),
                      if (payments.isEmpty)
                        Text('No payments yet.', style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
                      ...payments.take(8).map((p) => ListTile(
                            dense: true,
                            leading: Icon(Icons.receipt_long, color: statusColor(p['status'] as String)),
                            title: Text('${p['reference']} · ${p['amountNaira']}',
                                style: const TextStyle(fontSize: 13)),
                            subtitle: Text('${p['provider']} · ${_fmt(p['initiatedAt'])}',
                                style: const TextStyle(fontSize: 11)),
                            trailing: statusChip(p['status'] as String),
                          )),
                      const SizedBox(height: 12),
                      OutlinedButton(
                        onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                          builder: (_) => const SupportScreen(),
                        )),
                        child: const Text('Get help with this service'),
                      ),
                    ],
                  ),
                ),
    );
  }
}

String _fmt(dynamic iso) {
  final t = DateTime.tryParse(iso as String? ?? '');
  if (t == null) return '-';
  return '${t.day}/${t.month}/${t.year}';
}
