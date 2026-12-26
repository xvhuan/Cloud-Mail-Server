import emailUtils from '../utils/email-utils';
import { settingConst } from '../const/entity-const';

export function extractCode(message, { aiCode, aiCodeFilter }) {
	if (aiCode !== settingConst.aiCode.OPEN) return '';
	const filters = String(aiCodeFilter || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
	const address = (message.from?.address || '').toLowerCase();
	if (filters.length && !filters.includes(address) && !filters.includes(emailUtils.getDomain(address))) return '';
	const body = message.text || emailUtils.htmlToListText(message.html);
	const source = [message.subject, body].join(' ').slice(0, 6000);
	const marker = /验证码|校验码|动态码|安全码|一次性密码|verification code|security code|one[- ]time (?:password|code)|\bOTP\b|login code/i;
	const markerIndex = source.search(marker);
	if (markerIndex < 0) return '';
	const end = markerIndex + source.match(marker)[0].length;
	const token = /\b(?=[A-Z0-9]{4,8}\b)(?=[A-Z0-9]*\d)[A-Z0-9]+\b/;
	return source.slice(end, end + 48).match(token)?.[0] || source.slice(Math.max(0, markerIndex - 32), markerIndex).match(token)?.[0] || '';
}
