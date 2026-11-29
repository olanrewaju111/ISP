/// Buy Internet (UI-UX §6.6): product categories, plans with speed/allowance/
/// validity/price and FUP disclosure; service selection (existing or create);
/// scheduling (§6.7); payment from wallet; confirmation screen.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class BuyTab extends StatefulWidget {
  const BuyTab({super.key});

  @override
  State<BuyTab> createState() => _BuyTabState();
}

class _BuyTabState extends State<BuyTab> {
  List<Map<String, dynamic>> products = [];
  String? category;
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
      final d = await ApiClient(token).get('/api/mobile/products') as Map<String, dynamic>;
      setState(() { products = (d['products'] as List).cast<Map<String, dynamic>>(); loading = false; });
    } catch (e) {
      setState(() { error = e.toString(); loading = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    final categories = products.map((p) => p['category'] as String).toSet().toList();
    final shown = category == null ? products : products.where((p) => p['category'] == category).toList();
    final state = context.watch<AppState>();

    return Scaffold(
      appBar: AppBar(title: const Text('Buy Internet')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : error != null
              ? Center(child: Text(error!))
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      SizedBox(
                        height: 40,
                        child: ListView.separated(
                          scrollDirection: Axis.horizontal,
                          itemCount: categories.length,
                          separatorBuilder: (_, __) => const SizedBox(width: 8),
                          itemBuilder: (_, i) {
                            final c = categories[i];
                            return ChoiceChip(
                              label: Text(c.replaceAll('_', ' ').toLowerCase()),
                              selected: category == c,
                              onSelected: (_) => setState(() { category = category == c ? null : c; }),
                            );
                          },
                        ),
                      ),
                      const SizedBox(height: 8),
                      ...shown.map((p) => Card(
                            margin: const EdgeInsets.symmetric(vertical: 6),
                            child: Padding(
                              padding: const EdgeInsets.all(16),
                              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                Row(children: [
                                  Expanded(child: Text(p['name'] as String,
                                      style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800))),
                                  Text('₦${p['priceNaira']}',
                                      style: const TextStyle(fontWeight: FontWeight.w800, color: Color(0xFF059669), fontSize: 16)),
                                ]),
                                const SizedBox(height: 4),
                                Text('${p['category'] == 'TIME_BASED' ? _validityLabel(p) : _allowanceLabel(p)} · ${_speedLabel(p)} · ${_validityLabel(p)}',
                                    style: TextStyle(color: Colors.grey.shade700, fontSize: 12)),
                                const SizedBox(height: 8),
                                if (p['fup'] != null)
                                  Container(
                                    width: double.infinity,
                                    padding: const EdgeInsets.all(10),
                                    decoration: BoxDecoration(
                                      color: const Color(0xFFFFFBEB),
                                      borderRadius: BorderRadius.circular(10),
                                    ),
                                    child: Text((p['fup'] as Map<String, dynamic>)['disclosure'] as String,
                                        style: const TextStyle(fontSize: 11, color: Color(0xFF92400E))),
                                  ),
                                const SizedBox(height: 10),
                                SizedBox(
                                  height: 40,
                                  child: FilledButton(
                                    onPressed: () => _openPurchase(p),
                                    child: const Text('Buy this plan', style: TextStyle(fontSize: 13)),
                                  ),
                                ),
                              ]),
                            ),
                          )),
                      if (state.services.isEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Text('Tip: your first purchase creates a service — you will pick a location and identity.',
                              style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
                        ),
                    ],
                  ),
                ),
    );
  }

  String _allowanceLabel(Map<String, dynamic> p) {
    final mb = p['allowanceMb'] as num?;
    return mb == null ? 'Unlimited' : (mb >= 1024 ? '${(mb / 1024).toStringAsFixed(0)} GB' : '$mb MB');
  }

  String _speedLabel(Map<String, dynamic> p) {
    final dl = p['speed']?['downKbps'] as num?;
    return dl == null ? 'flexible speed' : '${(dl / 1000).toStringAsFixed(0)} Mbps';
  }

  String _validityLabel(Map<String, dynamic> p) {
    if (p['validityHours'] != null) return '${p['validityHours']}h validity';
    return '${p['validityDays'] ?? 30} day validity';
  }

  Future<void> _openPurchase(Map<String, dynamic> product) async {
    final state = context.read<AppState>();
    await showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (_) => PurchaseSheet(product: product, services: state.services),
    );
    try { await state.refreshHome(); } catch (_) {}
  }
}

class PurchaseSheet extends StatefulWidget {
  const PurchaseSheet({super.key, required this.product, required this.services});
  final Map<String, dynamic> product;
  final List<Map<String, dynamic>> services;

  @override
  State<PurchaseSheet> createState() => _PurchaseSheetState();
}

class _PurchaseSheetState extends State<PurchaseSheet> {
  String? serviceId;
  bool scheduled = false;
  DateTime scheduledTime = DateTime.now().add(const Duration(hours: 1));
  bool autoRenew = false;
  bool busy = false;
  Map<String, dynamic>? confirmation;

  @override
  void initState() {
    super.initState();
    if (widget.services.isNotEmpty) serviceId = widget.services.first['id'] as String;
  }

  Future<void> _submit() async {
    if (serviceId == null) {
      showInfo(context, 'Select a service first');
      return;
    }
    setState(() { busy = true; });
    try {
      final token = context.read<AppState>().api.token;
      final res = await ApiClient(token).post('/api/mobile/subscriptions', {
        'productId': widget.product['id'],
        'serviceId': serviceId,
        'activationMode': scheduled ? 'SCHEDULED' : 'NOW',
        if (scheduled) 'scheduledActivationTime': scheduledTime.toIso8601String(),
        'autoRenew': autoRenew,
      }) as Map<String, dynamic>;
      setState(() { confirmation = res['confirmation'] as Map<String, dynamic>? ?? res as Map<String, dynamic>; });
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { busy = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (confirmation != null) {
      // UI-UX 6.7 confirmation screen: product, service, amount, purchase time,
      // activation time, expected validity, renewal setting
      final c = confirmation!;
      return Padding(
        padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(context).viewInsets.bottom + 20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Icon(Icons.check_circle, color: Color(0xFF059669), size: 52),
            const SizedBox(height: 10),
            Text(c['product'] as String, textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
            Text('on ${c['service']}', textAlign: TextAlign.center, style: TextStyle(color: Colors.grey.shade600)),
            const SizedBox(height: 14),
            _row('Amount', '₦${c['amountNaira']}'),
            _row('Purchased', _fmt(c['purchaseTime'])),
            _row('Activation', _fmt(c['activationTime'])),
            _row('Expected validity', c['expectedValidityHours'] != null ? '${c['expectedValidityHours']} hours' : '${c['expectedValidityDays'] ?? '-'} days'),
            _row('Auto-renewal', c['autoRenew'] == true ? 'Enabled' : 'Disabled'),
            const SizedBox(height: 14),
            FilledButton(
              onPressed: () => Navigator.of(context).pop(),
              child: const Text('Done'),
            ),
          ],
        ),
      );
    }

    final p = widget.product;
    return Padding(
      padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(context).viewInsets.bottom + 20),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(p['name'] as String, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
            const SizedBox(height: 4),
            Text('₦${p['priceNaira']} · paid from wallet', style: TextStyle(color: Colors.grey.shade700)),
            const SizedBox(height: 14),
            const Text('Service'),
            const SizedBox(height: 6),
            if (widget.services.isEmpty)
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(color: const Color(0xFFFFFBEB), borderRadius: BorderRadius.circular(10)),
                child: const Text('You have no services yet. Create one from the My Services tab, then come back to buy.',
                    style: TextStyle(fontSize: 12, color: Color(0xFF92400E))),
              )
            else
              DropdownButtonFormField<String>(
                value: serviceId,
                items: widget.services.map((s) => DropdownMenuItem(
                      value: s['id'] as String,
                      child: Text('${s['name']} (${s['status'] == 'PENDING_INSTALL' ? 'pending install' : s['status'].toString().toLowerCase()})'),
                    )).toList(),
                onChanged: (v) => setState(() { serviceId = v; }),
                decoration: const InputDecoration(),
              ),
            const SizedBox(height: 12),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Schedule activation'),
              subtitle: const Text('Activate now, or pick a future time', style: TextStyle(fontSize: 12)),
              value: scheduled,
              onChanged: (v) => setState(() { scheduled = v; }),
            ),
            if (scheduled)
              SizedBox(
                height: 80,
                child: ListTile(
                  title: Text('Activate at ${scheduledTime.day}/${scheduledTime.month} ${scheduledTime.hour.toString().padLeft(2, '0')}:${scheduledTime.minute.toString().padLeft(2, '0')}'),
                  trailing: const Icon(Icons.edit_calendar),
                  onTap: () async {
                    final date = await showDatePicker(
                      context: context,
                      firstDate: DateTime.now(),
                      lastDate: DateTime.now().add(const Duration(days: 60)),
                      initialDate: scheduledTime,
                    );
                    if (date == null || !mounted) return;
                    final time = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(scheduledTime));
                    if (time == null || !mounted) return;
                    setState(() { scheduledTime = DateTime(date.year, date.month, date.day, time.hour, time.minute); });
                  },
                ),
              ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Enable auto-renewal'),
              subtitle: const Text('Renewal debits your wallet the full price each cycle', style: TextStyle(fontSize: 12)),
              value: autoRenew,
              onChanged: (v) => setState(() { autoRenew = v; }),
            ),
            const SizedBox(height: 6),
            FilledButton(
              onPressed: busy || widget.services.isEmpty ? null : _submit,
              child: busy
                  ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : Text('Confirm purchase — ₦${p['priceNaira']}'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _row(String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(children: [
        Text(label, style: TextStyle(color: Colors.grey.shade700, fontSize: 13)),
        const Spacer(),
        Text(value, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
      ]),
    );
  }

  String _fmt(dynamic iso) {
    final t = DateTime.tryParse(iso as String? ?? '');
    if (t == null) return '-';
    return '${t.day}/${t.month}/${t.year} ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
  }
}
