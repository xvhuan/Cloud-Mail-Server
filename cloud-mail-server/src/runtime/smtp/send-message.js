import { Resend } from 'resend';
import { sendOutboundEmailDirect } from './send-outbound-email';
import { domainMatchesList } from '../../utils/domain-uitls';
import emailUtils from '../../utils/email-utils';

export async function sendMessage(env, settings, message) {
	const { fromName, fromEmail, to, cc, bcc, subject, text, html, attachments, inReplyTo } = message;
	const envelope = [...to, ...cc, ...bcc];
	if (!envelope.length) return null;
	if (!env.sendProvider || env.sendProvider === 'smtp') {
		await sendOutboundEmailDirect(message);
		return null;
	}

	const headers = inReplyTo ? { 'In-Reply-To': inReplyTo, References: inReplyTo } : undefined;
	const fields = { to, subject, html, text, headers };
	if (cc.length) fields.cc = cc;
	if (bcc.length) fields.bcc = bcc;
	if (env.sendProvider === 'resend') {
		const domain = emailUtils.getDomain(fromEmail);
		const key = Object.keys(settings.resendTokens).find(pattern => domainMatchesList([pattern], domain));
		if (!key || !settings.resendTokens[key]) throw new Error('Resend token missing');
		const { data, error } = await new Resend(settings.resendTokens[key]).emails.send({
			...fields,
			from: fromName ? `"${fromName.replace(/["\\\r\n]/g, '')}" <${fromEmail}>` : fromEmail,
			attachments: attachments.map(item => ({ ...item, content: item.content.toString('base64') }))
		});
		if (error || !data?.id) throw new Error(error?.message || 'Resend delivery failed');
		return data.id;
	}
	if (env.sendProvider !== 'cloudflare' || !env.cfAccountId || !env.cfEmailToken) {
		throw new Error('Invalid email provider configuration');
	}
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.cfAccountId)}/email/sending/send`, {
		method: 'POST',
		headers: { Authorization: 'Bearer ' + env.cfEmailToken, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			...fields,
			from: { address: fromEmail, name: fromName },
			attachments: attachments.map(item => ({
				filename: item.filename,
				content: item.content.toString('base64'),
				type: item.contentType,
				disposition: item.contentId ? 'inline' : 'attachment',
				content_id: item.contentId
			}))
		}),
		signal: AbortSignal.timeout(30000)
	});
	const result = await response.json();
	if (!response.ok || !result.success) throw new Error(result.errors?.[0]?.message || 'Cloudflare delivery failed');
	return result.result?.message_id || null;
}
