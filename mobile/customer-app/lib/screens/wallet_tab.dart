/// Wallet (UI-UX §6.8): overview, fund wallet, funding history, transaction detail.
/// Monetary funds are always clearly distinguished from data allowance.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../utils/idempotency.dart';
import '../widgets/common.dart';

class WalletTab extends StatefulWidget {
  const WalletTab({super.key});

  @override
  State<WalletTab> createState() => _WalletTabState();
}

class _WalletTabState extends State<WalletTab> {
  Map<String, dynamic>? wallet;
  List<Map<String, dynamic>> transactions = [];
  bool loading = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() { loading = true; });
    try {
      if (!mounted) return;
      final token = context.read<AppState>().api.token;
      final d = await ApiClient(token).get('/api/mobile/wallet') as Map<String, dynamic>;
      setState(() {
        wallet = d['money'] as Map<String, dynamic>;
        transactions = (d['transactions'] as List).cast<Map<String, dynamic>>();
        loading = false;
      });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  Future<void> _openFundSheet() async {
    await showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (_) => const FundSheet(),
    );
    await _load();
    try { await context.read<AppState>().refreshHome(); } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    if (loading && wallet == null) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    return Scaffold(
      appBar: AppBar(title: const Text('Wallet')),
      floatingActionButton: FloatingActionButton.extended(
        backgroundColor: const Color(0xFF059669),
        onPressed: _openFundSheet,
        icon: const Icon(Icons.add),
        label: const Text('Fund wallet'),
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            walletBalanceCard(context,
                balance: (wallet?['balanceNaira'] ?? 0).toDouble(),
                sublabel: 'Money — available to spend'),
            const SizedBox(height: 8),
            Text(wallet?['status'] != null
                ? 'Wallet status: ${wallet?['status']} · funded total ₦${wallet?['totalFundedNaira']} · spent total ₦${wallet?['totalSpentNaira']}'
                : '',
                style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(color: const Color(0xFFEFF6FF).withValues(alpha: 0.6), borderRadius: BorderRadius.circular(10)),
              child: const Text('Wallet money is cash balance. Data allowance lives on your subscriptions (My Services).',
                  style: TextStyle(fontSize: 11, color: Color(0xFF1E40AF))),
            ),
            sectionHeader(context, 'Funding history'),
            if (transactions.isEmpty)
              Text('No transactions yet.', style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
            ...transactions.map((t) => Card(
                  child: ListTile(
                    onTap: () => _showDetail(t),
                    leading: Icon(
                      t['direction'] == 'CREDIT' ? Icons.south_west : Icons.north_east,
                      color: t['direction'] == 'CREDIT' ? const Color(0xFF059669) : const Color(0xFFDC2626),
                    ),
                    title: Text(
                      '${t['direction'] == 'CREDIT' ? '+' : '-'}₦${t['amountNaira']}',
                      style: TextStyle(fontWeight: FontWeight.w700, color: t['direction'] == 'CREDIT' ? const Color(0xFF059669) : const Color(0xFFDC2626)),
                    ),
                    subtitle: Text('${t['type']} · ${t['reference']}\n${_fmt(t['createdAt'])}',
                        style: const TextStyle(fontSize: 11)),
                    isThreeLine: true,
                  ),
                )),
            const SizedBox(height: 80),
          ],
        ),
      ),
    );
  }

  void _showDetail(Map<String, dynamic> t) {
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(t['reference'] as String),
        content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('Type: ${t['type']}'),
          Text('Direction: ${t['direction']}'),
          Text('Amount: ₦${t['amountNaira']}'),
          Text('Balance after: ₦${t['balanceAfterNaira']}'),
          Text('Date: ${_fmt(t['createdAt'])}'),
          if (t['note'] != null) Text('Note: ${t['note']}'),
        ]),
        actions: [TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('Close'))],
      ),
    );
  }

  String _fmt(dynamic iso) {
    final t = DateTime.tryParse(iso as String? ?? '');
    if (t == null) return '-';
    return '${t.day}/${t.month}/${t.year} ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
  }
}

class FundSheet extends StatefulWidget {
  const FundSheet({super.key});

  @override
  State<FundSheet> createState() => _FundSheetState();
}

class _FundSheetState extends State<FundSheet> {
  static const _pendingFundingKey = 'mwc.pending_funding_idempotency_key';
  static const _pendingFundingFingerprintKey = 'mwc.pending_funding_fingerprint';
  final _amount = TextEditingController(text: '2000');
  String provider = 'FLUTTERWAVE';
  bool busy = false;
  String? checkoutUrl;
  String? note;
  String? pendingRef;
  String? _fundIdempotencyKey;
  String? _fundIntentFingerprint;

  bool get isOpay => provider == 'OPAY';

  /// Opens the OPay cashier in the phone's browser. On a device with the OPay
  /// app installed, the cashier (created with `evokeOpay`) hands the session to
  /// the OPay app for authorization; the wallet is credited only after the
  /// platform's verified OPay callback/settlement path (never on this tap).
  Future<void> _openCheckout() async {
    if (checkoutUrl == null) return;
    await launchUrl(Uri.parse(checkoutUrl!), mode: LaunchMode.externalApplication);
  }

  Future<void> _submit() async {
    final amountNaira = num.tryParse(_amount.text) ?? 0;
    final fingerprint = '${amountNaira.toStringAsFixed(2)}:$provider';
    setState(() { busy = true; note = null; });
    try {
      final preferences = await SharedPreferences.getInstance();
      if (!mounted) return;
      if (_fundIdempotencyKey == null || _fundIntentFingerprint != fingerprint) {
        final storedFingerprint = preferences.getString(_pendingFundingFingerprintKey);
        final storedKey = preferences.getString(_pendingFundingKey);
        if (storedFingerprint == fingerprint &&
            storedKey != null &&
            RegExp(r'^[A-Za-z0-9._~-]{16,128}$').hasMatch(storedKey)) {
          _fundIdempotencyKey = storedKey;
        } else {
          _fundIdempotencyKey = newFundingIdempotencyKey();
          await preferences.setString(_pendingFundingKey, _fundIdempotencyKey!);
          await preferences.setString(_pendingFundingFingerprintKey, fingerprint);
        }
        _fundIntentFingerprint = fingerprint;
      }

      final token = context.read<AppState>().api.token;
      final res = await ApiClient(token).post('/api/mobile/wallet/fund', {
        'amountNaira': amountNaira,
        'provider': provider,
        'idempotencyKey': _fundIdempotencyKey,
      }) as Map<String, dynamic>;
      if (!mounted) return;
      final p = res['payment'] as Map<String, dynamic>;
      final status = p['status'] as String? ?? 'INITIATED';

      if (status == 'FAILED' || status == 'EXPIRED') {
        await preferences.remove(_pendingFundingKey);
        await preferences.remove(_pendingFundingFingerprintKey);
        if (!mounted) return;
        _fundIdempotencyKey = null;
        _fundIntentFingerprint = null;
        setState(() {
          checkoutUrl = null;
          pendingRef = p['reference'] as String?;
          note = 'This funding attempt did not complete. Start a new funding request to try again.';
        });
        return;
      }

      if (status == 'INITIATED' && p['checkoutUrl'] == null) {
        setState(() {
          checkoutUrl = null;
          pendingRef = p['reference'] as String?;
          note = res['note'] as String? ??
              'Your funding request is still processing. Do not submit another payment yet.';
        });
        return;
      }

      await preferences.remove(_pendingFundingKey);
      await preferences.remove(_pendingFundingFingerprintKey);
      if (!mounted) return;
      _fundIdempotencyKey = null;
      _fundIntentFingerprint = null;
      setState(() {
        checkoutUrl = p['checkoutUrl'] as String?;
        note = res['note'] as String?;
        pendingRef = p['reference'] as String?;
      });
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { busy = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(context).viewInsets.bottom + 20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Text('Fund wallet', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
          const SizedBox(height: 4),
          const Text('Payment is credited after the provider verifies your payment.',
              style: TextStyle(fontSize: 11, color: Colors.grey)),
          const SizedBox(height: 14),
          TextField(
            controller: _amount,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(hintText: 'Amount in ₦', prefixText: '₦ '),
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            children: [
              ChoiceChip(label: const Text('Flutterwave'), selected: provider == 'FLUTTERWAVE', onSelected: (_) => setState(() { provider = 'FLUTTERWAVE'; })),
              ChoiceChip(
                label: const Text('OPay app'),
                selected: isOpay,
                avatar: const Icon(Icons.phone_iphone, size: 16),
                onSelected: (_) => setState(() { provider = 'OPAY'; }),
              ),
              ChoiceChip(label: const Text('Bank transfer'), selected: provider == 'BANK_TRANSFER', onSelected: (_) => setState(() { provider = 'BANK_TRANSFER'; })),
            ],
          ),
          if (isOpay && checkoutUrl == null)
            const Padding(
              padding: EdgeInsets.only(top: 8),
              child: Text('You will authorize in your OPay app — tap pay, approve the request there, then come back.',
                  style: TextStyle(fontSize: 11, color: Color(0xFF92400E))),
            ),
          const SizedBox(height: 14),
          if (checkoutUrl != null) ...[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: const Color(0xFFF0FDF4), borderRadius: BorderRadius.circular(10)),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('Checkout link for $pendingRef:', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 12)),
                Text(checkoutUrl!, style: const TextStyle(fontSize: 11, color: Color(0xFF065F46))),
              ]),
            ),
            const SizedBox(height: 10),
            FilledButton.icon(
              onPressed: _openCheckout,
              icon: Icon(isOpay ? Icons.open_in_new : Icons.language),
              label: Text(isOpay ? 'Open the OPay app to pay' : 'Open checkout page'),
            ),
            if (isOpay)
              const Padding(
                padding: EdgeInsets.only(top: 8),
                child: Text('Approved the payment in your OPay app? Your wallet is credited automatically once OPay confirms — pull down to refresh.',
                    style: TextStyle(fontSize: 11, color: Color(0xFF065F46))),
              ),
          ] else ...[
            FilledButton(
              onPressed: busy ? null : _submit,
              child: busy
                  ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : const Text('Start payment'),
            ),
          ],
          if (note != null)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Text(note!, style: TextStyle(fontSize: 11, color: Colors.grey.shade700)),
            ),
        ],
      ),
    );
  }
}
).hasMatch(storedKey)) {
        _fundIdempotencyKey = storedKey;
      } else {
        _fundIdempotencyKey = newFundingIdempotencyKey();
        await preferences.setString(_pendingFundingKey, _fundIdempotencyKey!);
        await preferences.setString(_pendingFundingFingerprintKey, fingerprint);
      }
      _fundIntentFingerprint = fingerprint;
    }
    setState(() { busy = true; note = null; });
    try {
      final token = context.read<AppState>().api.token;
      final res = await ApiClient(token).post('/api/mobile/wallet/fund', {
        'amountNaira': amountNaira,
        'provider': provider,
        'idempotencyKey': _fundIdempotencyKey,
      }) as Map<String, dynamic>;
      final p = res['payment'] as Map<String, dynamic>;
      final status = p['status'] as String? ?? 'INITIATED';
      if (status == 'FAILED' || status == 'EXPIRED') {
        _fundIdempotencyKey = null;
        _fundIntentFingerprint = null;
        await preferences.remove(_pendingFundingKey);
        await preferences.remove(_pendingFundingFingerprintKey);
        setState(() {
          checkoutUrl = null;
          pendingRef = p['reference'] as String?;
          note = 'This funding attempt did not complete. Start a new funding request to try again.';
        });
        return;
      }
      if (status == 'INITIATED' && p['checkoutUrl'] == null) {
        setState(() {
          checkoutUrl = null;
          pendingRef = p['reference'] as String?;
          note = res['note'] as String? ??
              'Your funding request is still processing. Do not submit another payment yet.';
        });
        return;
      }
      _fundIdempotencyKey = null;
      _fundIntentFingerprint = null;
      await preferences.remove(_pendingFundingKey);
      await preferences.remove(_pendingFundingFingerprintKey);
      setState(() {
        checkoutUrl = p['checkoutUrl'] as String?;
        note = res['note'] as String?;
        pendingRef = p['reference'] as String?;
      });
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { busy = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.fromLTRB(20, 20, 20, MediaQuery.of(context).viewInsets.bottom + 20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Text('Fund wallet', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
          const SizedBox(height: 4),
          const Text('Payment is credited after the provider verifies your payment.',
              style: TextStyle(fontSize: 11, color: Colors.grey)),
          const SizedBox(height: 14),
          TextField(
            controller: _amount,
            keyboardType: TextInputType.number,
            decoration: const InputDecoration(hintText: 'Amount in ₦', prefixText: '₦ '),
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 8,
            children: [
              ChoiceChip(label: const Text('Flutterwave'), selected: provider == 'FLUTTERWAVE', onSelected: (_) => setState(() { provider = 'FLUTTERWAVE'; })),
              ChoiceChip(
                label: const Text('OPay app'),
                selected: isOpay,
                avatar: const Icon(Icons.phone_iphone, size: 16),
                onSelected: (_) => setState(() { provider = 'OPAY'; }),
              ),
              ChoiceChip(label: const Text('Bank transfer'), selected: provider == 'BANK_TRANSFER', onSelected: (_) => setState(() { provider = 'BANK_TRANSFER'; })),
            ],
          ),
          if (isOpay && checkoutUrl == null)
            const Padding(
              padding: EdgeInsets.only(top: 8),
              child: Text('You will authorize in your OPay app — tap pay, approve the request there, then come back.',
                  style: TextStyle(fontSize: 11, color: Color(0xFF92400E))),
            ),
          const SizedBox(height: 14),
          if (checkoutUrl != null) ...[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: const Color(0xFFF0FDF4), borderRadius: BorderRadius.circular(10)),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('Checkout link for $pendingRef:', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 12)),
                Text(checkoutUrl!, style: const TextStyle(fontSize: 11, color: Color(0xFF065F46))),
              ]),
            ),
            const SizedBox(height: 10),
            FilledButton.icon(
              onPressed: _openCheckout,
              icon: Icon(isOpay ? Icons.open_in_new : Icons.language),
              label: Text(isOpay ? 'Open the OPay app to pay' : 'Open checkout page'),
            ),
            if (isOpay)
              const Padding(
                padding: EdgeInsets.only(top: 8),
                child: Text('Approved the payment in your OPay app? Your wallet is credited automatically once OPay confirms — pull down to refresh.',
                    style: TextStyle(fontSize: 11, color: Color(0xFF065F46))),
              ),
          ] else ...[
            FilledButton(
              onPressed: busy ? null : _submit,
              child: busy
                  ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : const Text('Start payment'),
            ),
          ],
          if (note != null)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Text(note!, style: TextStyle(fontSize: 11, color: Colors.grey.shade700)),
            ),
        ],
      ),
    );
  }
}
