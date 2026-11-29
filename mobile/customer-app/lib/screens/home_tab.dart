/// Customer Home (UI-UX §6.4): greeting, wallet balance, active services and
/// subscriptions, usage summary, expiring subscriptions, scheduled activations,
/// promotions, notifications — with a service selector for multiple services.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import 'notifications_screen.dart';
import 'promotions_screen.dart';
import 'service_detail_screen.dart';

class HomeTab extends StatelessWidget {
  const HomeTab({super.key});

  @override
  Widget build(BuildContext context) {
    final state = context.watch<AppState>();
    final home = state.home;
    if (home == null) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    final services = state.services;
    final selected = state.selectedService;
    final active = selected?['activeSubscription'] as Map<String, dynamic>?;
    final expiring = ((home['expiringSubscriptions'] ?? []) as List).cast<Map<String, dynamic>>();
    final scheduled = ((home['scheduledActivations'] ?? []) as List).cast<Map<String, dynamic>>();
    final unread = state.notifications.where((n) => n['readAt'] == null).length;

    return Scaffold(
      appBar: AppBar(
        title: Text(home['greeting'] as String? ?? 'Hello'),
        actions: [
          Stack(alignment: Alignment.center, children: [
            IconButton(
              icon: const Icon(Icons.notifications_outlined),
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute(builder: (_) => const NotificationsScreen()),
              ),
            ),
            if (unread > 0)
              Positioned(
                right: 8, top: 10,
                child: Container(
                  padding: const EdgeInsets.all(4),
                  decoration: const BoxDecoration(color: Color(0xFFDC2626), shape: BoxShape.circle),
                  child: Text('$unread', style: const TextStyle(color: Colors.white, fontSize: 9)),
                ),
              ),
          ]),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: () => state.refreshHome(),
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            walletBalanceCard(context,
                balance: ((state.wallet?['balanceNaira'] ?? 0) as num).toDouble(),
                sublabel: 'Wallet balance'),
            const SizedBox(height: 12),
            if (services.isEmpty)
              Card(
                child: ListTile(
                  leading: const Icon(Icons.wifi_off_outlined),
                  title: const Text('No services yet'),
                  subtitle: const Text('Buy internet to set up your first service.'),
                ),
              ),
            if (state.serviceSelectorRequired)
              SizedBox(
                height: 40,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  itemCount: services.length,
                  separatorBuilder: (_, __) => const SizedBox(width: 8),
                  itemBuilder: (_, i) {
                    final s = services[i];
                    final isSel = selected != null && s['id'] == selected['id'];
                    return ChoiceChip(
                      label: Text(s['name'] as String),
                      selected: isSel,
                      onSelected: (_) => state.selectService(s['id'] as String),
                    );
                  },
                ),
              ),
            if (active != null) ...[
              sectionHeader(context, 'Current plan'),
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Row(children: [
                      Expanded(child: Text(active['product'] as String,
                          style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16))),
                      statusChip(active['status'] as String),
                    ]),
                    const SizedBox(height: 8),
                    Text(
                      '${active['usedMb']} MB used'
                      '${active['allowanceMb'] != null ? ' of ${active['allowanceMb']} MB' : ' (unlimited*)'}'
                      ' · ${active['daysRemaining']} day(s) left',
                      style: TextStyle(color: Colors.grey.shade700, fontSize: 13),
                    ),
                    if (active['allowanceMb'] != null) ...[
                      const SizedBox(height: 10),
                      LinearProgressIndicator(
                        value: ((active['usedMb'] as num) / (active['allowanceMb'] as num)).clamp(0.0, 1.0),
                        backgroundColor: Colors.grey.shade200,
                        color: const Color(0xFF059669),
                      ),
                    ],
                    const SizedBox(height: 6),
                    Text('* accounting data is near-real-time (interim updates apply)',
                        style: TextStyle(color: Colors.grey.shade500, fontSize: 10)),
                  ]),
                ),
              ),
            ],
            if (selected?['scheduledSubscription'] != null) ...[
              sectionHeader(context, 'Scheduled activation'),
              Card(
                child: ListTile(
                  leading: const Icon(Icons.schedule),
                  title: Text((selected!['scheduledSubscription'] as Map<String, dynamic>)['product'] as String),
                  subtitle: Text('Activates ${_fmtTime((selected['scheduledSubscription'] as Map<String, dynamic>)['activationTime'])}'),
                ),
              ),
            ],
            if (expiring.isNotEmpty) ...[
              sectionHeader(context, 'Expiring soon'),
              ...expiring.map((e) => Card(
                    color: const Color(0xFFFFFBEB),
                    child: ListTile(
                      leading: const Icon(Icons.timer_outlined, color: Color(0xFFD97706)),
                      title: Text(e['product'] as String),
                      subtitle: Text('${e['reference']} · ${e['daysRemaining']} day(s) left'),
                    ),
                  )),
            ],
            sectionHeader(context, 'Promotions',
                actionLabel: 'See all',
                onAction: () => Navigator.of(context).push(
                    MaterialPageRoute(builder: (_) => const PromotionsScreen()))),
            if (state.promotions.isEmpty)
              Text('No active promotions right now.',
                  style: TextStyle(color: Colors.grey.shade600, fontSize: 13)),
            ...state.promotions.take(3).map((p) => Card(
                  color: const Color(0xFFF0FDF4),
                  child: ListTile(
                    leading: const Icon(Icons.card_giftcard, color: Color(0xFF059669)),
                    title: Text(p['promotion'] as String),
                    subtitle: Text('${p['benefit']} · ${p['dataMb']} MB promotional balance'),
                  ),
                )),
            const SizedBox(height: 12),
            if (selected != null)
              FilledButton(
                onPressed: () => Navigator.of(context).push(MaterialPageRoute(
                  builder: (_) => ServiceDetailScreen(serviceId: selected['id'] as String),
                )),
                child: const Text('Open service detail'),
              ),
          ],
        ),
      ),
    );
  }
}

String _fmtTime(dynamic iso) {
  if (iso == null) return 'soon';
  final t = DateTime.tryParse(iso as String);
  if (t == null) return 'soon';
  return '${t.day}/${t.month}/${t.year} ${t.hour.toString().padLeft(2, '0')}:${t.minute.toString().padLeft(2, '0')}';
}
