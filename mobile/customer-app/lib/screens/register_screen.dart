/// Registration (UI-UX §6.3) — captures what account creation needs, then routes
/// to contact verification (FR-CUS-004).
import 'package:flutter/material.dart';
import '../api/api_client.dart';
import '../widgets/common.dart';
import 'verify_screen.dart';

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  final _name = TextEditingController();
  final _email = TextEditingController();
  final _phone = TextEditingController();
  final _password = TextEditingController();
  final _confirm = TextEditingController();
  final _address = TextEditingController();
  String? _area;
  bool busy = false;
  bool acceptedTerms = false;

  static const _areas = ['Lekki Phase 1', 'Ikeja', 'Surulere', 'Yaba', 'Ajah', 'Ikorodu', 'Other'];

  Future<void> _submit() async {
    if (_password.text != _confirm.text) {
      showError(context, ApiException('VALIDATION', 'Passwords do not match', 400));
      return;
    }
    if (!acceptedTerms) {
      showInfo(context, 'Please accept the terms to continue');
      return;
    }
    setState(() { busy = true; });
    try {
      final client = ApiClient(null);
      await client.post('/api/mobile/auth/register', {
        'name': _name.text.trim(),
        'email': _email.text.trim(),
        'phone': _phone.text.trim(),
        'password': _password.text,
        'area': _area,
        'address': _address.text.trim(),
        'type': 'RESIDENTIAL',
      });
      if (mounted) {
        Navigator.of(context).pushReplacement(MaterialPageRoute(
          builder: (_) => VerifyScreen(email: _email.text.trim(), passwordResetMode: false),
        ));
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
      appBar: AppBar(title: const Text('Create your account')),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text('Full name'), const SizedBox(height: 6),
            TextField(controller: _name, decoration: const InputDecoration(hintText: 'Adebayo Johnson')),
            const SizedBox(height: 14),
            const Text('Email address'), const SizedBox(height: 6),
            TextField(controller: _email, keyboardType: TextInputType.emailAddress,
                decoration: const InputDecoration(hintText: 'you@example.com')),
            const SizedBox(height: 14),
            const Text('Phone number'), const SizedBox(height: 6),
            TextField(controller: _phone, keyboardType: TextInputType.phone,
                decoration: const InputDecoration(hintText: '+2348012345678')),
            const SizedBox(height: 14),
            const Text('Area'), const SizedBox(height: 6),
            DropdownButtonFormField<String>(
              value: _area,
              items: _areas.map((a) => DropdownMenuItem(value: a, child: Text(a))).toList(),
              onChanged: (v) => setState(() { _area = v; }),
              decoration: const InputDecoration(hintText: 'Select your area'),
            ),
            const SizedBox(height: 14),
            const Text('Installation address'), const SizedBox(height: 6),
            TextField(controller: _address, decoration: const InputDecoration(hintText: 'House number and street')),
            const SizedBox(height: 14),
            const Text('Password'), const SizedBox(height: 6),
            TextField(controller: _password, obscureText: true,
                decoration: const InputDecoration(hintText: 'At least 8 characters')),
            const SizedBox(height: 14),
            const Text('Confirm password'), const SizedBox(height: 6),
            TextField(controller: _confirm, obscureText: true,
                decoration: const InputDecoration(hintText: 'Repeat your password')),
            const SizedBox(height: 16),
            CheckboxListTile(
              value: acceptedTerms,
              onChanged: (v) => setState(() { acceptedTerms = v ?? false; }),
              controlAffinity: ListTileControlAffinity.leading,
              contentPadding: EdgeInsets.zero,
              title: const Text('I accept the terms of service and privacy notice',
                  style: TextStyle(fontSize: 13)),
            ),
            FilledButton(
              onPressed: busy ? null : _submit,
              child: busy
                  ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : const Text('Create account'),
            ),
          ],
        ),
      ),
    );
  }
}
