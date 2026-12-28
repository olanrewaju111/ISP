import 'package:flutter_test/flutter_test.dart';
import 'package:heedfx_customer/utils/idempotency.dart';

void main() {
  test('funding keys are 256-bit lowercase hex strings', () {
    final key = newFundingIdempotencyKey();
    expect(key, matches(RegExp(r'^[a-f0-9]{64}$')));
  });

  test('new funding intents receive independent keys', () {
    final keys = List.generate(128, (_) => newFundingIdempotencyKey());
    expect(keys.toSet().length, keys.length);
  });
}
