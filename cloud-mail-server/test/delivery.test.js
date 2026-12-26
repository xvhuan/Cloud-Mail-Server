import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SMTPServer } from 'smtp-server';
import { sendMessage } from '../src/runtime/smtp/send-message.js';
import { extractCode } from '../src/service/code-service.js';

const deliveries = [];
const server = new SMTPServer({
	disabledCommands: ['AUTH', 'STARTTLS'],
	authOptional: true,
	onData(stream, session, done) {
		const chunks = [];
		stream.on('data', chunk => chunks.push(chunk));
		stream.on('end', () => {
			deliveries.push({
				to: session.envelope.rcptTo.map(item => item.address),
				raw: Buffer.concat(chunks).toString()
			});
			done();
		});
	}
});

const message = {
	fromName: 'Admin',
	fromEmail: 'admin@example.org',
	to: ['team@example.net'],
	cc: ['copy@example.net'],
	bcc: ['private@example.net'],
	subject: 'Review',
	text: 'Please review.',
	attachments: []
};

const connect = net.connect;
const resolveMx = dns.resolveMx;
const originalFetch = globalThis.fetch;
try {
	server.listen(0, '127.0.0.1');
	await once(server.server, 'listening');
	dns.resolveMx = async () => [{ exchange: 'localhost', priority: 0 }];
	syncBuiltinESMExports();
	net.connect = () => connect({ host: '127.0.0.1', port: server.server.address().port });
	await sendMessage({}, {}, message);
	assert.equal(deliveries.length, 1);
	assert.deepEqual(deliveries[0].to, [...message.to, ...message.cc, ...message.bcc]);
	assert.match(deliveries[0].raw, /^Cc: .*copy@example.net/m);
	assert.doesNotMatch(deliveries[0].raw, /private@example.net|^Bcc:/im);

	const requests = [];
	globalThis.fetch = async (url, options) => {
		requests.push({ host: new URL(url).hostname, body: JSON.parse(options.body) });
		return Response.json({ success: true, id: 'resend-id', result: { message_id: 'cloudflare-id' } });
	};
	const settings = { resendTokens: { 'example.org': 're_test' } };
	assert.equal(await sendMessage({ sendProvider: 'resend' }, settings, message), 'resend-id');
	assert.equal(await sendMessage({ sendProvider: 'cloudflare', cfAccountId: 'example', cfEmailToken: 'test' }, settings, message), 'cloudflare-id');
	assert.deepEqual(requests.map(item => item.host), ['api.resend.com', 'api.cloudflare.com']);
	for (const request of requests) {
		assert.deepEqual(request.body.bcc, message.bcc);
		assert.deepEqual(request.body.cc, message.cc);
	}
	assert.equal(extractCode({ subject: '登录验证码 832651' }, { aiCode: 0 }), '832651');
	assert.equal(extractCode({ subject: '订单编号 832651' }, { aiCode: 0 }), '');
	assert.equal(extractCode({ subject: 'OTP: 832651' }, { aiCode: 1 }), '');
	console.log('delivery and local code tests passed');
} finally {
	globalThis.fetch = originalFetch;
	net.connect = connect;
	dns.resolveMx = resolveMx;
	syncBuiltinESMExports();
	server.close();
}
