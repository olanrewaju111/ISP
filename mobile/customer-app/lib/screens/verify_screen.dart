/// Contact verification / password reset (UI-UX §6.3, FR-CUS-004).
/// In this environment the API returns the code in the response (dev delivery);
/// production sends it over SMS/email.
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../state/app_state.dart';
import '../widgets/common.dart';

class VerifyScreen extends StatefulWidget {
  const VerifyScreen({super.key, required this.email, required this.passwordResetMode});
  final String email;
  final bool passwordResetMode;

  @override
  State<VerifyScreen> createState() => _VerifyScreenState();
}

class _VerifyScreenState extends State<VerifyScreen> {
  final _code = TextEditingController();
  final _newPassword = TextEditingController();
  String? devCode;
  bool busy = false;

  @override
  void initState() {
    super.initState();
    if (widget.passwordResetMode && widget.email.isNotEmpty) _requestCode();
  }

  Future<void> _requestCode() async {
    try {
      final data = await ApiClient(null).post('/api/mobile/auth/reset', {'email': widget.email}) as Map<String, dynamic>;
      setState(() { devCode = data['devVerificationCode'] as String?; });
      if (mounted && devCode != null) showInfo(context, 'Reset code (dev delivery): $devCode');
    } catch (e) {
      if (mounted) showError(context, e);
    }
  }

  Future<void> _submit() async {
    setState(() { busy = true; });
    try {
      final client = ApiClient(null);
      if (widget.passwordResetMode) {
        await client.post('/api/mobile/auth/verify', {
          'email': widget.email,
          'code': _code.text.trim(),
          'mode': 'password_reset',
          'newPassword': _newPassword.text,
        });
        if (mounted) {
          showInfo(context, 'Password updated — please log in');
          Navigator.of(context).popUntil((r) => r.isFirst);
        }
      } else {
        await client.post('/api/mobile/auth/verify', {'email': widget.email, 'code': _code.text.trim()});
        // refresh home so contactVerified flips
        if (mounted) {
          await context.read<AppState>().refreshHome();
          Navigator.of(context).popUntil((r) => r.isFirst);
        }
      }
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() { busy = false; });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(widget.passwordResetMode ? 'Reset password' : 'Verify contact')),
      body: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              widget.passwordResetMode
                  ? 'Enter the code sent to ${widget.email} and choose a new password.'
                  : 'We sent a 6-digit code to ${widget.email}. Enter it to verify your contact.',
              style: TextStyle(color: Colors.grey.shade700),
            ),
            if (devCode != null) ...[
              const SizedBox(height: 8),
              Text('Dev code: $devCode', style: const TextStyle(fontWeight: FontWeight.w700, color: Color(0xFF059669))),
            ],
            const SizedBox(height: 16),
            TextField(controller: _code, keyboardType: TextInputType.number, maxLength: 6,
                decoration: const InputDecoration(hintText: '6-digit code', counterText: '')),
            if (widget.passwordResetMode) ...[
              const SizedBox(height: 14),
              TextField(controller: _newPassword, obscureText: true,
                  decoration: const InputDecoration(hintText: 'New password (min 8 characters)')),
            ],
            const SizedBox(height: 18),
            FilledButton(
              onPressed: busy ? null : _submit,
              child: busy
                  ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : Text(widget.passwordResetMode ? 'Reset password' : 'Verify'),
            ),
            if (widget.passwordResetMode)
              TextButton(onPressed: _requestCode, child: const Text('Resend code')),
          ],
        ),
      ),
    );
  }
}
