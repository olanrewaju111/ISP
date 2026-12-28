import 'dart:math' as math;

/// Creates a high-entropy client key for one funding intent.
/// Callers retain the returned key across retries of that same intent.
String newFundingIdempotencyKey() {
  final random = math.Random.secure();
  return List<int>.generate(32, (_) => random.nextInt(256))
      .map((value) => value.toRadixString(16).padLeft(2, '0'))
      .join();
}
