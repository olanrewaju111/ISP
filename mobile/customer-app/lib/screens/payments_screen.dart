/// Payments & transactions history (UI-UX §6.13): reference, amount, method,
/// status, date, associated purchase.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class PaymentsScreen extends StatefulWidget {
  const PaymentsScreen({super.key});

  @override
  State<PaymentsScreen> createState() => _PaymentsScreenState();
}

class _PaymentsScreenState extends State<PaymentsScreen> {
  List<Map<String, dynamic>> payments = [];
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
      final d = await ApiClient(token).get('/api/mobile/payments') as Map<String, dynamic>;
      setState(() { payments = (d['payments'] as List).cast<Map<String, dynamic>>(); loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Payments & transactions')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : RefreshIndicator(
              onRefresh: _load,
              child: payments.isEmpty
                  ? ListView(children: [const SizedBox(height: 120), emptyState('No payments', 'Wallet funding and purchases will appear here.')])
                  : ListView.separated(
                      padding: const EdgeInsets.all(16),
                      itemCount: payments.length,
                      separatorBuilder: (_, __) => const SizedBox(height: 8),
                      itemBuilder: (_, i) {
                        final p = payments[i];
                        final refunded = (p['refundedAmountNaira'] as num?)?.toDouble() ?? 0;
                        final reserved = (p['refundReservedAmountNaira'] as num?)?.toDouble() ?? 0;
                        final refundLine = reserved > 0
                            ? 'Refund under review: ₦${reserved.toStringAsFixed(2)} reserved'
                            : refunded > 0
                                ? 'Refunded: ₦${refunded.toStringAsFixed(2)}'
                                : '';
                        return Card(
                          child: ListTile(
                            leading: Icon(Icons.receipt_long, color: statusColor(p['status'] as String)),
                            title: Text('₦${p['amountNaira']} · ${p['reference']}',
                                style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                            subtitle: Text(
                                '${p['provider']} · ${p['purpose'].toString().toLowerCase().replaceAll('_', ' ')}\n${_fmt(p['initiatedAt'])}${p['failureReason'] != null ? ' · ${p['failureReason']}' : ''}${refundLine.isNotEmpty ? '\n' + refundLine : ''}',
                                style: const TextStyle(fontSize: 11)),
                            isThreeLine: true,
                            trailing: statusChip(p['status'] as String),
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
