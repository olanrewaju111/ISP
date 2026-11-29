/// Usage + FUP status (UI-UX §6.10/6.11): download/upload/total usage, remaining
/// data, usage period, last updated — and for FUP plans: threshold, percentage
/// consumed, remaining before threshold, normal/post-FUP speed, reset time and
/// current enforcement state. Accounting data is never presented as real-time.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class UsageScreen extends StatefulWidget {
  const UsageScreen({super.key, required this.serviceId});
  final String serviceId;

  @override
  State<UsageScreen> createState() => _UsageScreenState();
}

class _UsageScreenState extends State<UsageScreen> {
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
      final d = await ApiClient(token).get('/api/mobile/services/${widget.serviceId}') as Map<String, dynamic>;
      setState(() { data = d; loading = false; });
    } catch (e) {
      setState(() { loading = false; });
      if (mounted) showError(context, e);
    }
  }

  String _resetTime(String? periodKey) {
    // monthly window resets on the 1st of the next month
    if (periodKey == null) return 'n/a';
    final parts = periodKey.split('-');
    final year = int.parse(parts[0]);
    final month = int.parse(parts[1]);
    final next = DateTime(year + (month == 12 ? 1 : 0), month == 12 ? 1 : month + 1, 1);
    return '${next.day}/${next.month}/${next.year}';
  }

  @override
  Widget build(BuildContext context) {
    final service = data?['service'] as Map<String, dynamic>?;
    final sub = service?['activeSubscription'] as Map<String, dynamic>?;
    final fup = sub?['fup'] as Map<String, dynamic>?;
    final sessions = ((data?['sessions'] ?? []) as List).cast<Map<String, dynamic>>();
    final lastUpdate = sessions.isNotEmpty ? sessions.first['lastUpdateAt'] as String? : null;
    final daily = data?['dailyUsage'] as Map<String, dynamic>?;

    return Scaffold(
      appBar: AppBar(title: const Text('Usage & FUP')),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : sub == null
              ? emptyState('No active subscription', 'Buy a plan to start using data.')
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      Card(
                        child: Padding(
                          padding: const EdgeInsets.all(16),
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            Text('This period', style: TextStyle(color: Colors.grey.shade600, fontSize: 12)),
                            const SizedBox(height: 8),
                            Text('${sub['usedMb']} MB total used',
                                style: const TextStyle(fontSize: 26, fontWeight: FontWeight.w800)),
                            const SizedBox(height: 4),
                            Text('Download ${sub['downloadUsedMb']} MB · Upload ${sub['uploadUsedMb']} MB',
                                style: TextStyle(color: Colors.grey.shade700, fontSize: 13)),
                            if (sub['allowanceMb'] != null) ...[
                              const SizedBox(height: 12),
                              LinearProgressIndicator(
                                value: ((sub['usedMb'] as num) / (sub['allowanceMb'] as num)).clamp(0.0, 1.0),
                                backgroundColor: Colors.grey.shade200,
                              ),
                              const SizedBox(height: 6),
                              Text('${(sub['allowanceMb'] as num) - (sub['usedMb'] as num)} MB remaining',
                                  style: const TextStyle(fontWeight: FontWeight.w600)),
                            ] else
                              const Padding(
                                padding: EdgeInsets.only(top: 8),
                                child: Text('Unlimited plan — subject to fair usage below.'),
                              ),
                            const SizedBox(height: 10),
                            Text('Last accounting update: ${lastUpdate ?? '-'}',
                                style: TextStyle(color: Colors.grey.shade600, fontSize: 11)),
                            const Text('Usage reflects the last interim-update, not live traffic.',
                                style: TextStyle(color: Color(0xFFD97706), fontSize: 11)),
                          ]),
                        ),
                      ),
                      if (daily != null) _dailyChartCard(daily),
                      if (fup != null && fup['applicable'] == true) ...[
                        sectionHeader(context, 'Fair Usage Policy — ${fup['policyName']}'),
                        Card(
                          child: Padding(
                            padding: const EdgeInsets.all(16),
                            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                              _row('Threshold', '${_fmtGb(fup['thresholdMb'])} per cycle'),
                              _row('Counted usage', '${fup['usedMb']} MB'),
                              _row('Consumed', '${fup['percentUsed']}%'),
                              _row('Remaining before threshold',
                                  '${((fup['thresholdMb'] as num) - (fup['usedMb'] as num)).round()} MB'),
                              _row('Normal speed', '${(sub['speed']['downKbps'] as num?)?.toStringAsFixed(0) ?? '-'} kbps / ${(sub['speed']['upKbps'] as num?)?.toStringAsFixed(0) ?? '-'} kbps'),
                              _row('Post-FUP speed',
                                  fup['postAction'] == 'BLOCK' ? 'Suspended' : '${fup['postSpeedKbps']} kbps'),
                              _row('Reset time', _resetTime(fup['periodKey'] as String?)),
                              const SizedBox(height: 10),
                              Row(children: [
                                const Text('Enforcement state'),
                                const Spacer(),
                                statusChip(fup['state'] as String),
                              ]),
                            ]),
                          ),
                        ),
                      ] else if (sub?['allowanceMb'] == null)
                        const Padding(
                          padding: EdgeInsets.all(8),
                          child: Text('No FUP policy applies to this plan.'),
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

  /// Per-day usage chart (UI-UX §6.10 honesty: derived from RADIUS accounting
  /// deltas, never presented as live; the server's derivedNote is rendered
  /// verbatim). Zero-dependency: stacked Containers, no chart package.
  /// Defensive against an older backend that omits fields.
  Widget _dailyChartCard(Map<String, dynamic> daily) {
    final days = ((daily['days'] ?? []) as List).cast<Map<String, dynamic>>();
    if (days.isEmpty) return const SizedBox.shrink();
    final truncated = daily['truncated'] == true;
    final note = daily['derivedNote'] as String?;
    final tz = daily['timeZone'] as String?;
    double maxTotal = 0;
    for (final d in days) {
      final down = (d['downMb'] as num?)?.toDouble() ?? 0;
      final up = (d['upMb'] as num?)?.toDouble() ?? 0;
      if (down + up > maxTotal) maxTotal = down + up;
    }
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Text('Usage — last ${days.length} days',
                style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14)),
            const Spacer(),
            if (tz != null) Text(tz, style: TextStyle(color: Colors.grey.shade600, fontSize: 11)),
          ]),
          const SizedBox(height: 6),
          Row(children: [
            _legendDot(const Color(0xFF059669), 'Down'),
            const SizedBox(width: 12),
            _legendDot(const Color(0xFF0284C7), 'Up'),
          ]),
          const SizedBox(height: 8),
          SizedBox(
            height: 110,
            child: maxTotal <= 0
                ? const Center(
                    child: Text('No usage recorded yet — bars appear after the line first dials in.',
                        textAlign: TextAlign.center,
                        style: TextStyle(color: Colors.grey, fontSize: 12)),
                  )
                : Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
                    for (final d in days) Expanded(child: _dayBar(d, maxTotal)),
                  ]),
          ),
          if (note != null) ...[
            const SizedBox(height: 8),
            Text(note, style: TextStyle(color: Colors.grey.shade600, fontSize: 11)),
          ],
          if (truncated)
            const Padding(
              padding: EdgeInsets.only(top: 4),
              child: Text(
                  'Partial view — accounting event volume exceeded the rollup cap; recent activity may be under-counted.',
                  style: TextStyle(color: Color(0xFFD97706), fontSize: 11)),
            ),
        ]),
      ),
    );
  }

  /// One stacked bar: down (green) below up (sky) — same colour semantics as
  /// the portal chart. Bars scale against the window max; a zero day renders
  /// as a 1px baseline tick so the row of day labels still makes sense.
  Widget _dayBar(Map<String, dynamic> d, double maxTotal) {
    final down = (d['downMb'] as num?)?.toDouble() ?? 0;
    final up = (d['upMb'] as num?)?.toDouble() ?? 0;
    final total = down + up;
    const barArea = 88.0;
    final h = total <= 0 ? 0.0 : (total / maxTotal) * barArea;
    final downH = total <= 0 ? 0.0 : (down / total) * h;
    final upH = h - downH;
    final day = d['day'] as String? ?? '';
    final short = day.length >= 10 ? day.substring(5) : day;
    return Tooltip(
      message: total <= 0
          ? '${short.isEmpty ? day : short}  no usage recorded'
          : '${short.isEmpty ? day : short}  down ${(down / 1024).toStringAsFixed(2)} GB · up ${(up / 1024).toStringAsFixed(2)} GB',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 1.5),
        child: Column(mainAxisAlignment: MainAxisAlignment.end, children: [
          if (upH > 0) Container(height: upH, width: double.infinity, color: const Color(0xFF0284C7)),
          if (downH > 0) Container(height: downH, width: double.infinity, color: const Color(0xFF059669)),
          if (h <= 0) Container(height: 1, width: double.infinity, color: Colors.grey.shade300),
          const SizedBox(height: 3),
          Text(short, style: const TextStyle(fontSize: 8, color: Colors.grey), overflow: TextOverflow.clip),
        ]),
      ),
    );
  }

  Widget _legendDot(Color c, String label) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Container(width: 8, height: 8, color: c),
      const SizedBox(width: 3),
      Text(label, style: TextStyle(color: Colors.grey.shade600, fontSize: 11)),
    ]);
  }
}

String _fmtGb(dynamic mb) {
  final v = (mb as num);
  return v >= 1024 ? '${(v / 1024).toStringAsFixed(1)} GB' : '${v.toStringAsFixed(0)} MB';
}
