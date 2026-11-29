/// Shared widgets: balance cards, chips, section headers, empty states.
import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

final nairaFmt = NumberFormat.currency(locale: 'en_NG', symbol: '₦', decimalDigits: 2);

Widget sectionHeader(BuildContext context, String title, {String? actionLabel, VoidCallback? onAction}) {
  return Padding(
    padding: const EdgeInsets.only(bottom: 8, top: 16),
    child: Row(
      children: [
        Text(title, style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700)),
        const Spacer(),
        if (actionLabel != null && onAction != null)
          TextButton(onPressed: onAction, child: Text(actionLabel)),
      ],
    ),
  );
}

Widget walletBalanceCard(BuildContext context, {required double balance, required String sublabel}) {
  return Container(
    width: double.infinity,
    padding: const EdgeInsets.all(20),
    decoration: BoxDecoration(
      color: const Color(0xFF059669),
      borderRadius: BorderRadius.circular(18),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(sublabel, style: const TextStyle(color: Colors.white70, fontSize: 13)),
        const SizedBox(height: 6),
        Text(nairaFmt.format(balance),
            style: const TextStyle(color: Colors.white, fontSize: 30, fontWeight: FontWeight.w800)),
        const SizedBox(height: 4),
        const Text('Wallet money is separate from your data allowance',
            style: TextStyle(color: Colors.white60, fontSize: 11)),
      ],
    ),
  );
}

Color statusColor(String status) {
  switch (status.toUpperCase()) {
    case 'ACTIVE':
    case 'SUCCESSFUL':
    case 'ONLINE':
    case 'RESOLVED':
      return const Color(0xFF059669);
    case 'PENDING':
    case 'PENDING_INSTALL':
    case 'SCHEDULED':
    case 'IN_PROGRESS':
    case 'APPROACHING':
      return const Color(0xFFD97706);
    case 'EXPIRED':
    case 'FAILED':
    case 'SUSPENDED':
    case 'RESTRICTED':
    case 'OPEN':
      return const Color(0xFFDC2626);
    default:
      return Colors.grey.shade600;
  }
}

Widget statusChip(String status) {
  return Container(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
    decoration: BoxDecoration(
      color: statusColor(status).withValues(alpha: 0.12),
      borderRadius: BorderRadius.circular(999),
    ),
    child: Text(status.replaceAll('_', ' ').toLowerCase(),
        style: TextStyle(color: statusColor(status), fontSize: 11, fontWeight: FontWeight.w700)),
  );
}

Widget emptyState(String title, String subtitle) {
  return Center(
    child: Padding(
      padding: const EdgeInsets.all(32),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(Icons.inbox_outlined, size: 48, color: Colors.grey.shade400),
          const SizedBox(height: 12),
          Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(height: 4),
          Text(subtitle, textAlign: TextAlign.center,
              style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
        ],
      ),
    ),
  );
}

void showError(BuildContext context, Object error) {
  ScaffoldMessenger.of(context).showSnackBar(
    SnackBar(content: Text(error.toString()), backgroundColor: const Color(0xFFDC2626)),
  );
}

void showInfo(BuildContext context, String message) {
  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
}
