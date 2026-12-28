/// Account tab (UI-UX §6.2/6.3): profile, notifications, payments history,
/// support, password reset, terms & privacy, logout.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import 'payments_screen.dart';
import 'support_screen.dart';
import 'notifications_screen.dart';
import 'promotions_screen.dart';
import 'verify_screen.dart';
import 'sessions_screen.dart';

class AccountTab extends StatelessWidget {
  const AccountTab({super.key});

  @override
  Widget build(BuildContext context) {
    final state = context.watch<AppState>();
    final customer = state.customer;
    final customerName = (customer?['name'] as String?)?.trim() ?? '';
    final avatarInitial = customerName.isEmpty ? '?' : customerName.substring(0, 1).toUpperCase();
    return Scaffold(
      appBar: AppBar(title: const Text('Account')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Row(children: [
                CircleAvatar(
                  radius: 26,
                  backgroundColor: const Color(0xFF059669),
                  child: Text(
                    avatarInitial,
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800, fontSize: 20),
                  ),
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(customer?['name'] as String? ?? '-', style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
                    Text('${customer?['code']} · ${customer?['accountNumber']}',
                        style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
                    const SizedBox(height: 4),
                    Row(children: [
                      Icon(
                        customer?['contactVerified'] == true ? Icons.verified : Icons.error_outline,
                        size: 14,
                        color: customer?['contactVerified'] == true ? const Color(0xFF059669) : const Color(0xFFD97706),
                      ),
                      const SizedBox(width: 4),
                      Text(
                        customer?['contactVerified'] == true ? 'Contact verified' : 'Contact not verified',
                        style: TextStyle(fontSize: 12, color: Colors.grey.shade700),
                      ),
                    ]),
                  ]),
                ),
              ]),
            ),
          ),
          sectionHeader(context, 'Preferences & history'),
          _tile(context, Icons.receipt_long_outlined, 'Payments & transactions',
              'Funding history and payment statuses', () => _push(context, const PaymentsScreen())),
          _tile(context, Icons.local_offer_outlined, 'Promotions',
              'Promotional balances and offers', () => _push(context, const PromotionsScreen())),
          _tile(context, Icons.notifications_outlined, 'Notifications',
              'Service, payment and FUP alerts', () => _push(context, const NotificationsScreen())),
          _tile(context, Icons.devices_outlined, 'Signed-in devices',
              'Review and revoke devices using your account', () => _push(context, const SessionsScreen())),
          _tile(context, Icons.support_agent_outlined, 'Support',
              'Raise tickets and follow progress', () => _push(context, const SupportScreen())),
          if (customer != null && customer['contactVerified'] != true)
            _tile(context, Icons.verified_outlined, 'Verify contact',
                'Confirm your email/phone with the code', () => _push(context, VerifyScreen(
                    email: (state.customer?['email'] ?? '') as String? ?? '', passwordResetMode: false))),
          _tile(context, Icons.lock_reset_outlined, 'Reset password',
              'Send a reset code to your contact', () => _push(context, VerifyScreen(email: '', passwordResetMode: true))),
          sectionHeader(context, 'Legal'),
          _tile(context, Icons.description_outlined, 'Terms of service', null, () => _showLegal(context, 'Terms of service',
              'myWorldConnect provides internet services on a prepaid basis. Plan prices, validity and fair usage terms are shown before each purchase. This demo deployment is for pilot use.')),
          _tile(context, Icons.privacy_tip_outlined, 'Privacy notice', null, () => _showLegal(context, 'Privacy notice',
              'myWorldConnect stores your name, contact details, address and usage/accounting records to deliver and support your service. Usage data is retained for reconciliation.')),
          const SizedBox(height: 20),
          OutlinedButton(
            style: OutlinedButton.styleFrom(
              minimumSize: const Size.fromHeight(48),
              side: const BorderSide(color: Color(0xFFDC2626)),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            onPressed: () async {
              final ok = await showDialog<bool>(
                context: context,
                builder: (ctx) => AlertDialog(
                  title: const Text('Log out?'),
                  content: const Text('You will need your password to log back in.'),
                  actions: [
                    TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
                    FilledButton(
                      style: FilledButton.styleFrom(backgroundColor: const Color(0xFFDC2626)),
                      onPressed: () => Navigator.of(ctx).pop(true),
                      child: const Text('Log out'),
                    ),
                  ],
                ),
              );
              if (ok == true && context.mounted) await context.read<AppState>().logout();
            },
            child: const Text('Log out', style: TextStyle(color: Color(0xFFDC2626))),
          ),
          const SizedBox(height: 12),
          Text('myWorldConnect customer app',
              textAlign: TextAlign.center, style: TextStyle(color: Colors.grey.shade400, fontSize: 11)),
        ],
      ),
    );
  }

  Widget _tile(BuildContext context, IconData icon, String title, String? subtitle, VoidCallback onTap) {
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      child: ListTile(
        onTap: onTap,
        leading: Icon(icon, color: const Color(0xFF059669)),
        title: Text(title, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
        subtitle: subtitle != null ? Text(subtitle, style: const TextStyle(fontSize: 11)) : null,
        trailing: const Icon(Icons.chevron_right, size: 18),
      ),
    );
  }

  void _push(BuildContext context, Widget screen) {
    Navigator.of(context).push(MaterialPageRoute(builder: (_) => screen));
  }

  void _showLegal(BuildContext context, String title, String body) {
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(title),
        content: Text(body, style: const TextStyle(fontSize: 13)),
        actions: [TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('Close'))],
      ),
    );
  }
}
