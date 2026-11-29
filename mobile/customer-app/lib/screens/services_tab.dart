/// My Services (UI-UX §6.5): service list with package and usage summary.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';
import 'service_detail_screen.dart';

class ServicesTab extends StatelessWidget {
  const ServicesTab({super.key});

  @override
  Widget build(BuildContext context) {
    final state = context.watch<AppState>();
    if (state.home == null) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    return Scaffold(
      appBar: AppBar(title: const Text('My Services')),
      body: RefreshIndicator(
        onRefresh: () => state.refreshHome(),
        child: state.services.isEmpty
            ? ListView(children: [const SizedBox(height: 120), emptyState('No services', 'Buy internet to set up your first service.')])
            : ListView.separated(
                padding: const EdgeInsets.all(16),
                itemCount: state.services.length,
                separatorBuilder: (_, __) => const SizedBox(height: 10),
                itemBuilder: (_, i) {
                  final s = state.services[i];
                  final sub = s['activeSubscription'] as Map<String, dynamic>?;
                  return Card(
                    child: ListTile(
                      onTap: () => Navigator.of(context).push(MaterialPageRoute(
                        builder: (_) => ServiceDetailScreen(serviceId: s['id'] as String),
                      )),
                      leading: Icon(
                        s['type'] == 'HOTSPOT' ? Icons.wifi : Icons.router,
                        color: const Color(0xFF059669),
                      ),
                      title: Text(s['name'] as String, style: const TextStyle(fontWeight: FontWeight.w700)),
                      subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text('${s['type']} · ${s['location']}', style: const TextStyle(fontSize: 12)),
                        const SizedBox(height: 4),
                        sub != null
                            ? Text('${sub['product']} · ${sub['usedMb']} MB used · ${sub['daysRemaining']}d left',
                                style: TextStyle(color: Colors.grey.shade700, fontSize: 12))
                            : const Text('No active package',
                                style: TextStyle(fontSize: 12, color: Color(0xFFD97706))),
                      ]),
                      trailing: statusChip(s['status'] as String),
                    ),
                  );
                },
              ),
      ),
    );
  }
}
