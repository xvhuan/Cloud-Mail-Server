import orm from '../entity/orm';
import email from '../entity/email';
import { emailListColumns } from '../lib/email-list-columns';
import { attConst, emailConst, isDel, settingConst } from '../const/entity-const';
import { getTableColumns, isNull, and, desc, eq, gt, inArray, notInArray, lt, count, asc, sql, ne, or, like, lte, gte } from 'drizzle-orm';
import { star } from '../entity/star';
import settingService from './setting-service';
import accountService from './account-service';
import BizError from '../error/biz-error';
import emailUtils from '../utils/email-utils';
import r2Service from './r2-service';
import { sendMessage } from '../runtime/smtp/send-message';
import attService from './att-service';
import { parseHTML } from 'linkedom';
import userService from './user-service';
import roleService from './role-service';
import user from '../entity/user';
import starService from './star-service';
import dayjs from 'dayjs';
import kvConst from '../const/kv-const';
import { t } from '../i18n/i18n'
import domainUtils from '../utils/domain-uitls';
import account from "../entity/account";
import { att } from '../entity/att';
import telegramService from './telegram-service';
import webhookService from './webhook-service';
import { extractCode } from './code-service';
import verifyUtils from '../utils/verify-utils';
const EMAIL_LIST_TEXT_LEN = 200;

const emailService = {

	toListText(item) {
		const raw = emailUtils.htmlToListText(item.content) || emailUtils.formatText(item.text);
		return raw.replace(/\s+/g, ' ').trim().slice(0, EMAIL_LIST_TEXT_LEN);
	},

	async list(c, params, userId) {

		let {
			emailId,
			type,
			accountId,
			size,
			timeSort,
			allReceive,
			text,
			searchType,
			startDate,
			endDate,
		} = params;

		const trash = params.folder === 'trash';
		const folderId = Number(params.folderId ?? 0);
		if (!Number.isSafeInteger(folderId) || folderId < 0) throw new BizError(t('folderInvalid'));
		const defaultMailbox = !trash && !folderId;
		size = Number(size);
		type = Number(type);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		accountId = Number(accountId);
		allReceive = Number(allReceive);

		if (isNaN(type)) {
			type = 0;
		}

		if (defaultMailbox && isNaN(accountId)) {
			throw new BizError(t('emptyAccountId'));
		}

		if (!Number.isSafeInteger(size) || size < 1) {
			size = 10;
		}

		if (size > 50) {
			size = 50;
		}

		if (defaultMailbox && isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			if (!accountRow || accountRow.userId !== userId) throw new BizError(t('emptyAccountId'));
			allReceive = accountRow.allReceive;
		}

		const filters = this.emailListFilters({
			userId, accountId, type, allReceive, trash, folderId, text, searchType, startDate, endDate
		});
		let cursor;
		if (trash && emailId) {
			cursor = sql`(${email.createTime}, ${email.emailId}) < (
				SELECT anchor.create_time, anchor.email_id FROM email AS anchor
				WHERE anchor.email_id = ${emailId} AND anchor.user_id = ${userId}
			)`;
		} else if (!trash && emailId) {
			cursor = timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId);
		}

		const starFilter = and(eq(star.emailId, email.emailId), eq(star.userId, userId));
		const starId = trash
			? sql`(select ${star.starId} from ${star} where ${starFilter} limit 1)`
			: star.starId;
		const db = orm(c);
		const query = db
			.select({
				...emailListColumns,
				starId
			})
			.from(email)
			.innerJoin(account, eq(account.accountId, email.accountId))
			.where(and(...filters, cursor));

		if (trash) {
			query.orderBy(desc(email.createTime), desc(email.emailId));
		} else {
			query.leftJoin(star, starFilter);
			query.orderBy(timeSort ? asc(email.emailId) : desc(email.emailId));
		}

		const listQuery = query.limit(size);
		const queries = [listQuery];
		if (!cursor) {
			queries.push(db.select({ total: count() }).from(email)
				.innerJoin(account, eq(account.accountId, email.accountId))
				.where(and(...filters)));

			if (defaultMailbox) {
				queries.push(db.select({
					emailId: email.emailId,
					accountId: email.accountId,
					userId: email.userId,
				}).from(email).where(and(
					eq(email.userId, userId),
					eq(email.type, type),
					eq(email.folderId, 0),
					eq(email.isDel, isDel.NORMAL),
					allReceive ? undefined : eq(email.accountId, accountId)
				)).orderBy(desc(email.emailId)).limit(1));
			}
		}

		const [rows, totals, latest] = cursor ? [await listQuery.all()] : await db.batch(queries);
		await this.fillMissingSummaries(c, rows);
		const list = rows.map(item => ({
			...item,
			isStar: item.starId != null ? 1 : 0
		}));

		if (cursor) return { list };
		const total = totals[0].total;
		if (!defaultMailbox) return { list, total };
		const latestEmail = latest[0] ?? { emailId: 0, accountId, userId };
		return { list, total, latestEmail };
	},

	async message(c, id, { userId, admin = false }) {
		const emailId = Number(id);
		if (!Number.isSafeInteger(emailId) || emailId <= 0) throw new BizError(t('mailNotFound'), 404);
		const db = orm(c);
		const match = eq(email.emailId, emailId);
		const item = admin
			? await db.select().from(email).where(match).get()
			: await db.select(getTableColumns(email)).from(email)
				.innerJoin(account, eq(account.accountId, email.accountId))
				.where(and(match, eq(email.userId, userId), eq(account.userId, userId),
					eq(account.isDel, isDel.NORMAL), inArray(email.isDel, [isDel.NORMAL, emailConst.TRASH])))
				.get();
		if (!item) throw new BizError(t('mailNotFound'), 404);
		item.attList = await attService.selectByEmailIds(c, [emailId]);
		return item;
	},

	createTimeCondition({ startDate, endDate, userId }) {
		if (!startDate && !endDate) return null;
		const parts = [];
		if (userId) parts.push(sql`e.user_id = ${userId}`);
		if (startDate) parts.push(sql`e.create_time >= ${startDate}`);
		if (endDate) parts.push(sql`e.create_time <= ${endDate}`);
		return sql`${email.emailId} IN (SELECT e.email_id FROM email AS e WHERE ${sql.join(parts, sql` AND `)})`;
	},

	emailAddressCondition(pattern) {
		return or(sql`${email.toEmail} ILIKE ${pattern}`, sql`${email.sendEmail} ILIKE ${pattern}`);
	},

	emailListFilters({
		userId,
		accountId,
		type,
		allReceive,
		trash,
		folderId,
		text,
		searchType,
		startDate,
		endDate,
	}) {
		const conditions = [
			eq(email.userId, userId),
			eq(email.isDel, trash ? emailConst.TRASH : isDel.NORMAL),
			eq(account.isDel, isDel.NORMAL),
		];
		if (!trash && folderId) {
			conditions.push(eq(email.folderId, folderId), sql`${email.folderId} > 0`);
		} else if (!trash) {
			conditions.push(eq(email.folderId, 0), eq(email.type, type));
			if (!allReceive) conditions.push(eq(email.accountId, accountId));
		}

		return conditions.concat(this.mailSearchFilters({ text, searchType, startDate, endDate }, userId));
	},

	mailSearchFilters({ text, searchType, startDate, endDate }, userId) {
		const conditions = [];
		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} ILIKE ${searchText}`);
			}

			if (searchType === 'content') {
				conditions.push(
					or(
						sql`${email.text} ILIKE ${searchText}`,
						sql`${email.content} ILIKE ${searchText}`,
					)
				);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} ILIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} ILIKE ${searchText}`);
			}

			if (searchType === 'recipientAddress') {
				conditions.push(sql`${email.toEmail} ILIKE ${searchText}`);
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate, userId });
		if (timeCond) conditions.push(timeCond);

		return conditions;
	},

	allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate }) {
		const conditions = [ne(email.status, emailConst.status.SAVING)];

		if (type === 'send') {
			conditions.push(eq(email.type, emailConst.type.SEND));
		}

		if (type === 'receive') {
			conditions.push(eq(email.type, emailConst.type.RECEIVE));
		}

		if (type === 'delete') {
			conditions.push(eq(email.isDel, isDel.DELETE));
		}

		if (type === 'noone') {
			conditions.push(eq(email.status, emailConst.status.NOONE));
		}

		if (userEmail) {
			conditions.push(sql`${user.email} ILIKE ${userEmail + '%'}`);
		}

		if (accountEmail) {
			conditions.push(this.emailAddressCondition(accountEmail + '%'));
		}

		if (name) {
			conditions.push(sql`${email.name} ILIKE ${name + '%'}`);
		}

		if (subject) {
			conditions.push(sql`${email.subject} ILIKE ${subject + '%'}`);
		}

		if (text?.trim() && searchType) {
			const searchText = `%${text.trim()}%`;

			if (searchType === 'subject') {
				conditions.push(sql`${email.subject} ILIKE ${searchText}`);
			}

			if (searchType === 'sender') {
				conditions.push(sql`${email.name} ILIKE ${searchText}`);
			}

			if (searchType === 'senderAddress') {
				conditions.push(sql`${email.sendEmail} ILIKE ${searchText}`);
			}

			if (searchType === 'user') {
				conditions.push(sql`${user.email} ILIKE ${searchText}`);
			}

			if (searchType === 'account') {
				conditions.push(this.emailAddressCondition(searchText));
			}
		}

		const timeCond = this.createTimeCondition({ startDate, endDate });
		if (timeCond) conditions.push(timeCond);

		if (emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		return conditions;
	},

	async delete(c, { emailIds }, userId) {
		await orm(c).update(email).set({ isDel: emailConst.TRASH, trashTime: sql`CURRENT_TIMESTAMP` })
			.where(this.userMailFilter(userId, emailIds, isDel.NORMAL)).run();
	},

	async restore(c, { emailIds }, userId) {
		await orm(c).update(email).set({ isDel: isDel.NORMAL, trashTime: null })
			.where(this.userMailFilter(userId, emailIds, emailConst.TRASH)).run();
	},

	async trashDelete(c, { emailIds }, userId) {
		const { syncDelete } = await settingService.query(c);
		const filter = this.userMailFilter(userId, emailIds, emailConst.TRASH);
		await this.deleteFromTrash(c, filter, syncDelete);
	},

	async deleteFromTrash(c, filter, syncDelete) {
		const deleted = await orm(c).update(email)
			.set({ isDel: isDel.DELETE, trashTime: null })
			.where(filter)
			.returning({ emailId: email.emailId }).all();
		if (syncDelete === settingConst.syncDelete.OPEN && deleted.length) {
			await this.physicsDelete(c, { emailIds: deleted.map(row => row.emailId).join(',') });
		}
		return deleted.length;
	},

	receive(c, params, cidAttList, r2domain) {
		params.content = this.imgReplace(params.content, cidAttList, r2domain)
		return orm(c).insert(email).values({ ...params, summary: this.toListText(params) }).returning().get();
	},

	normalizeAddressList(value) {
		if (value == null || value === '') {
			return [];
		}
		const list = Array.isArray(value) ? value : [value];
		const result = [];
		const seen = new Set();
		for (const item of list) {
			const address = String(item ?? '').trim();
			if (!address) {
				continue;
			}
			if (!verifyUtils.isEmail(address)) {
				throw new BizError(t('notEmail'));
			}
			const key = address.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			result.push(address);
		}
		return result;
	},

	// 发送入口：公共校验、参数准备、渠道选择和结果汇总。
	async send(c, params, userId) {
		let {
			accountId, //发送账号id
			name, //发件人名字
			sendType, //发件类型
			emailId, //邮件id，如果是回复邮件会带
			receiveEmail, //收件人邮箱
			ccEmail, //抄送
			bccEmail, //密送
			text, //邮件纯文本
			content, //邮件内容
			subject, //邮件标题
			attachments = [] //附件
		} = params;

		receiveEmail = this.normalizeAddressList(receiveEmail);
		if (!receiveEmail.length) throw new BizError(t('notEmail'));
		ccEmail = this.normalizeAddressList(ccEmail);
		bccEmail = this.normalizeAddressList(bccEmail);
		const takenAddress = new Set((receiveEmail || []).map(item => String(item).toLowerCase()));
		ccEmail = ccEmail.filter(address => !takenAddress.has(address.toLowerCase()));
		ccEmail.forEach(address => takenAddress.add(address.toLowerCase()));
		bccEmail = bccEmail.filter(address => !takenAddress.has(address.toLowerCase()));

		const settings = await settingService.query(c);
		const { r2Domain, send, domainList } = settings;
		let { imageDataList, html } = await attService.toImageUrlHtml(c, content);

		//判断是否关闭发件功能
		if (send === settingConst.send.CLOSE) {
			throw new BizError(t('disabledSend'), 403);
		}

		const userRow = await userService.selectById(c, userId);
		const roleRow = await roleService.selectById(c, userRow.type);

		// 分开发送不带抄送和密送。
		const separate = params.manyType === 'divide';
		if (separate) {
			ccEmail = [];
			bccEmail = [];
		}
		const copyCount = ccEmail.length + bccEmail.length;
		const quotaCount = receiveEmail.length + copyCount;

		//判断接收方是不是全部为站内邮箱
		const isInternal = address => domainUtils.domainMatchesList(domainList, emailUtils.getDomain(address));
		const allInternal = [...receiveEmail, ...ccEmail, ...bccEmail].every(isInternal);

		if (c.env.admin !== userRow.email) {

			//发件被禁用
			if (roleRow.sendType === 'ban') {
				throw new BizError(t('bannedSend'), 403);
			}

			//发件被禁用
			if (roleRow.sendType === 'internal' && !allInternal) {
				throw new BizError(t('onlyInternalSend'), 403);
			}

		}

		//如果不是管理员，权限设置了发送次数
		if (c.env.admin !== userRow.email && roleRow.sendCount) {

			if (userRow.sendCount >= roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLimit'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLimit'), 403);
			}

			if (userRow.sendCount + quotaCount > roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLack'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLack'), 403);
			}

		}

		const accountRow = await accountService.selectById(c, accountId);

		if (!accountRow) {
			throw new BizError(t('senderAccountNotExist'));
		}

		if (accountRow.userId !== userId) {
			throw new BizError(t('sendEmailNotCurUser'));
		}

		if (c.env.admin !== userRow.email) {
			//用户没有这个域名的使用权限
			if(!roleService.hasAvailDomainPerm(roleRow.availDomain, accountRow.email)) {
				throw new BizError(t('noDomainPermSend'),403)
			}

		}

		//没有发件人名字自动截取
		if (!name) {
			name = emailUtils.getName(accountRow.email);
		}

		let emailRow = {
			messageId: null
		};

		//如果是回复邮件
		if (sendType === 'reply') {

			emailRow = await this.selectById(c, emailId);

			if (!emailRow || (emailRow.userId !== userId && userRow.email !== c.env.admin)) {
				throw new BizError(t('notExistEmailReply'));
			}

		}

		const sendParams = {
			name,
			accountEmail: accountRow.email,
			receiveEmail,
			ccEmail,
			bccEmail,
			subject,
			text,
			html,
			attachments: [...imageDataList, ...attachments],
			sendType,
			messageId: emailRow.messageId
		};

		if (imageDataList.length > 10) {
			throw new BizError(t('imageAttLimit'));
		}
		if (attachments.length > 10) {
			throw new BizError(t('attLimit'));
		}

		if (!allInternal) {
			const perMessageCount = (separate ? 1 : receiveEmail.length) + copyCount;
			if (perMessageCount > 50) {
				throw new BizError(t('recipientLimit'));
			}
		}

		const recipientNames = await this.latestSenderNames(c, userId, [...receiveEmail, ...ccEmail, ...bccEmail]);
		const deliveries = this.deliver(c, { separate, settings, isInternal, sendParams, saveParams: {
			accountId, userId, name, subject, text, html, recipientNames, sendEmail: accountRow.email, ccEmail, bccEmail,
			messageId: emailRow.messageId, sendType, roleRow, r2Domain, imageDataList, attachments
		} });

		const emailResults = [];
		let sendError = '';

		// 渠道每完成一组发送并保存记录后返回结果，后续发送失败仍保留已完成部分。
		for await (const delivery of deliveries) {
			if (delivery.error) {
				sendError = delivery.error.message;
				break;
			}

			emailResults.push(...delivery.emails);
		}

		if (!separate) {
			if (sendError) throw new BizError(sendError);
			return emailResults;
		}

		// 分开发送只返回尚未完成的收件人，供前端保留并重试。
		const sentRecipients = emailResults.flatMap(item =>
			JSON.parse(item.recipient).map(recipient => recipient.address)
		);
		return {
			emails: emailResults,
			failedRecipients: sendParams.receiveEmail.filter(address => !sentRecipients.includes(address)),
			error: sendError
		};
	},

	async *deliver(c, { separate, settings, isInternal, sendParams, saveParams }) {
		const groups = separate ? sendParams.receiveEmail.map(address => [address]) : [sendParams.receiveEmail];
		const files = await this.toSmtpAttachments(c, saveParams.imageDataList, saveParams.attachments);
		const external = address => !isInternal(address);
		for (const receiveEmail of groups) {
			const { ccEmail, bccEmail, name, accountEmail, subject, text, html, messageId } = sendParams;
			const internal = [...receiveEmail, ...ccEmail, ...bccEmail].filter(isInternal);
			const message = {
				fromName: name, fromEmail: accountEmail, subject, text, html, attachments: files,
				to: receiveEmail.filter(external), cc: ccEmail.filter(external), bcc: bccEmail.filter(external),
				inReplyTo: messageId, references: messageId
			};
			let providerId;
			try {
				providerId = await sendMessage(c.env, settings, message);
			} catch (error) {
				yield { error };
				return;
			}
			const sent = await this.saveSentEmail(c, { ...saveParams, receiveEmail, providerId });
			if (internal.length) {
				const rows = await this.HandleOnSiteEmail(c, internal, sent, sent.attList);
				await this.forwardOnSiteEmail(c, rows, message);
			}
			yield { emails: [sent] };
		}
	},

	async latestSenderNames(c, userId, addresses) {
		const { results } = await c.env.db.prepare(`
			SELECT DISTINCT ON (LOWER(send_email)) LOWER(send_email) AS address, name
			FROM email WHERE user_id = ? AND type = 0 AND is_del = 0 AND LOWER(send_email) = ANY(?::text[])
			ORDER BY LOWER(send_email), email_id DESC
		`).bind(userId, addresses.map(address => address.toLowerCase())).all();
		return new Map(results.map(row => [row.address, row.name?.trim()]));
	},

	async saveSentEmail(c, params) {
		const toRecipient = address => ({ address, name: params.recipientNames.get(address.toLowerCase()) || emailUtils.getName(address) });
		const {
			accountId, userId, name, subject, text, html, sendEmail, receiveEmail,
			ccEmail = [], bccEmail = [],
			providerId, messageId, sendType,
			roleRow, r2Domain, attachments
		} = params;
		const imageDataList = params.imageDataList.map(item => ({
			...item, contentId: `<${item.contentId.replace(/^<|>$/g, '')}>`
		}));
		const emailData = {
			sendEmail, senderEmail: sendEmail, toEmail: receiveEmail.join(', '), unread: emailConst.unread.READ,
			name, subject, text, accountId, userId,
			content: this.imgReplace(html, imageDataList, r2Domain),
			status: emailConst.status.SENT,
			type: emailConst.type.SEND,
			resendEmailId: providerId,
			recipient: JSON.stringify(receiveEmail.map(toRecipient)),
			cc: JSON.stringify(ccEmail.map(toRecipient)),
			bcc: JSON.stringify(bccEmail.map(toRecipient))
		};
		if (sendType === 'reply') {
			emailData.inReplyTo = messageId;
			emailData.relation = messageId;
		}
		const deliveredCount = receiveEmail.length + ccEmail.length + bccEmail.length;
		const emailResult = await c.env.db.transaction(async db => {
			const tx = { env: { ...c.env, db } };
			if (roleRow.sendCount && roleRow.sendType !== 'internal') {
				await userService.incrUserSendCount(tx, deliveredCount, userId);
			}
			const row = await orm(tx).insert(email).values({ ...emailData, summary: this.toListText(emailData) }).returning().get();
			if (imageDataList.length) await attService.saveArticleAtt(tx, imageDataList, userId, accountId, row.emailId);
			if (attachments?.length) await attService.saveSendAtt(tx, attachments, userId, accountId, row.emailId);
			row.attList = await attService.selectByEmailIds(tx, [row.emailId]);
			return row;
		});

		const dateStr = dayjs().format('YYYY-MM-DD');
		let daySendTotal = await c.env.kv.get(kvConst.SEND_DAY_COUNT + dateStr);

		//记录每天发件次数统计
		if (!daySendTotal) {
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(deliveredCount), { expirationTtl: 60 * 60 * 24 });
		} else  {
			daySendTotal = Number(daySendTotal) + deliveredCount
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(daySendTotal), { expirationTtl: 60 * 60 * 24 });
		}

		return emailResult;
	},

	toAttachmentBuffer(content) {
		if (!content) return null;
		if (Buffer.isBuffer(content)) return content;
		if (content instanceof Uint8Array) return Buffer.from(content);
		if (content instanceof ArrayBuffer) return Buffer.from(content);
		if (typeof content === 'string') {
			const base64 = content.includes(',') ? content.split(',').pop() : content;
			return Buffer.from(base64 || '', 'base64');
		}
		return null;
	},

	async toSmtpAttachments(c, imageDataList = [], attachments = []) {
		const smtpAttachments = [];

		for (const image of imageDataList) {
			let content = this.toAttachmentBuffer(image.buff || image.content);

			if (!content && image.key) {
				const obj = await r2Service.getObj(c, image.key);
				if (obj?.body) {
					content = this.toAttachmentBuffer(obj.body);
				}
			}

			if (!content) continue;

			smtpAttachments.push({
				filename: image.filename || 'inline-image',
				contentType: image.mimeType || image.contentType || 'application/octet-stream',
				contentId: image.contentId,
				content
			});
		}

		for (const item of attachments || []) {
			const content = this.toAttachmentBuffer(item.content);
			if (!content) continue;
			smtpAttachments.push({
				filename: item.filename || 'attachment.bin',
				contentType: item.contentType || item.type || 'application/octet-stream',
				content
			});
		}

		return smtpAttachments;
	},

	//处理站内邮件发送
	async HandleOnSiteEmail(c, receiveEmail, sendEmailData, attList) {

		const settings = await settingService.query(c);
		const { noRecipient } = settings;
		const code = extractCode({ subject: sendEmailData.subject, text: sendEmailData.text, html: sendEmailData.content, from: { address: sendEmailData.sendEmail } }, settings);

		//查询所有收件人账号信息
		let accountList = await orm(c).select().from(account).where(inArray(sql`LOWER(${account.email})`, receiveEmail.map(value => value.toLowerCase()))).all();

		// 对于含+未精确匹配的收件人，获取基础地址账号
		const plusEmails = receiveEmail.filter(
			e => e.includes('+') && !accountList.some(a => a.email.toLowerCase() === e.toLowerCase())
		);
		const baseAccounts = [];
		if (plusEmails.length > 0) {
			const baseEmails = [...new Set(
				plusEmails.map(e => emailUtils.getBaseEmail(e)).filter(Boolean)
			)];
			const existing = new Set(accountList.map(a => a.email.toLowerCase()));
			const needed = baseEmails.filter(e => !existing.has(e.toLowerCase()));
			if (needed.length > 0) {
				const rows = await orm(c).select().from(account)
					.where(inArray(sql`LOWER(${account.email})`, needed.map(value => value.toLowerCase()))).all();
				baseAccounts.push(...rows);
			}
		}

		// 合并精确匹配和基础地址匹配的账号用于权限查询
		const allAccounts = [...accountList, ...baseAccounts];

		//查询所有收件人权限身份
		const userIds = allAccounts.map(accountRow => accountRow.userId);
		let roleList = await roleService.selectByUserIds(c, userIds);

		//封装数据库准备保存到数据库
		const emailDataList = [];

		for (const email of receiveEmail) {

			//把发件人邮件改成收件
			const emailValues = { ...sendEmailData, code, resendEmailId: null }
			emailValues.bcc = '[]';
			emailValues.status = emailConst.status.RECEIVE;
			emailValues.type = emailConst.type.RECEIVE;
			emailValues.toEmail = email;
			emailValues.toName = emailUtils.getName(email);
			delete emailValues.emailId;

			let accountRow = allAccounts.find(accountRow => accountRow.email.toLowerCase() === email.toLowerCase());

			// 精确匹配不到时回退到主地址（去掉 +tag）
			if (!accountRow && email.includes('+')) {
				const baseEmail = emailUtils.getBaseEmail(email);
				accountRow = allAccounts.find(accountRow => accountRow.email.toLowerCase() === baseEmail.toLowerCase());
			}

			//如果收件人存在就把邮件信息改成收件人的
			if (accountRow) {

				//设置给收件人保存
				emailValues.userId = accountRow.userId;
				emailValues.accountId = accountRow.accountId;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.RECEIVE;

				const roleRow = roleList.find(roleRow => roleRow.userId === accountRow.userId);

				let { banEmail, availDomain } = roleRow;

				//如果收件人没有这个域名的使用权限和有邮件拦截，就把邮件改为拒收状态
				if (email !== c.env.admin) {

					if (!roleService.hasAvailDomainPerm(availDomain, email)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is not authorized to use this domain.`;
					} else if(roleService.isBanEmail(banEmail, sendEmailData.sendEmail)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is disabled from receiving emails.`;
					}

				}

				emailDataList.push(emailValues);

			} else {

				//设置无收件人邮件信息
				emailValues.userId = 0;
				emailValues.accountId = 0;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.NOONE;

				//如果无人收件关闭改为拒收
				if (noRecipient === settingConst.noRecipient.CLOSE) {
					emailValues.status = emailConst.status.BOUNCED;
					emailValues.message = `Recipient not found: <${email}>`;
				}

				emailDataList.push(emailValues);

			}

		}

		//保存邮件
		const receiveEmailList = emailDataList.filter(emailRow => emailRow.status === emailConst.status.RECEIVE || emailRow.status === emailConst.status.NOONE);
		const emailRowList = await c.env.db.transaction(async db => {
			const store = orm({ env: { db } });
			const rows = [];
			for (const emailData of receiveEmailList) {
				const row = await store.insert(email).values({ ...emailData, summary: this.toListText(emailData) }).returning().get();
				if (attList?.length) {
					await store.insert(att).values(attList.map(({ attId, ...item }) => ({
						...item, emailId: row.emailId, accountId: row.accountId, userId: row.userId
					}))).run();
				}
				rows.push(row);
			}
			return rows;
		});
		for (const row of emailRowList) c.env.notifyMail?.(row);

		const bouncedEmail = emailDataList.find(emailRow => emailRow.status === emailConst.status.BOUNCED);


		let status = emailConst.status.DELIVERED;
		let message = ''
		//如果有拒收邮件，就把发件人的邮件改成拒收
		if (bouncedEmail) {
			const messageJson = { message: bouncedEmail.message };
			message = JSON.stringify(messageJson);
			status = emailConst.status.BOUNCED;
		}

		await orm(c).update(email).set({ status, message: message }).where(eq(email.emailId, sendEmailData.emailId)).run();

		return emailRowList;
	},

	// 规则转发：只按所属用户登录邮箱匹配。
	matchForwardRule({ ruleEmail, userEmail }) {
		const users = String(ruleEmail || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
		return !!(userEmail && users.includes(String(userEmail).toLowerCase()));
	},

	//站内邮件不经过 email 事件，在这里按转发规则推送
	async forwardOnSiteEmail(c, emailRowList, message) {

		const { tgBotStatus, tgChatId, forwardStatus, forwardEmail, webhookStatus, webhookUrl, webhookRetry, webhookSecret, ruleEmail, ruleType } = await settingService.query(c);

		if (ruleType === settingConst.ruleType.RULE) {
			const userIds = [...new Set(emailRowList.map(row => row.userId).filter(Boolean))];
			const userRows = userIds.length
				? await orm(c).select({ userId: user.userId, email: user.email }).from(user).where(inArray(user.userId, userIds)).all()
				: [];
			const userEmailById = Object.fromEntries(userRows.map(row => [row.userId, row.email]));
			emailRowList = emailRowList.filter(emailRow => this.matchForwardRule({
				ruleEmail,
				userEmail: userEmailById[emailRow.userId]
			}));
		}

		for (const emailRow of emailRowList) {

			//转发到TG
			if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
				await telegramService.sendEmailToBot(c, emailRow);
			}

			//转发到 Webhook
			if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
				await webhookService.sendEmail(c, emailRow, webhookUrl, webhookRetry, webhookSecret);
			}

		}

		if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail && emailRowList.length) {
			const settings = await settingService.query(c);
			const targets = forwardEmail.split(',').map(value => value.trim()).filter(Boolean);
			for (const address of targets) {
				try {
					await sendMessage(c.env, settings, { ...message, to: [address], cc: [], bcc: [] });
				} catch (error) {
					console.error('Forward failed:', error.message);
				}
			}
		}
	},

	imgReplace(content, cidAttList, r2domain) {

		if (!content) {
			return ''
		}

		const { document } = parseHTML(content);

		const images = Array.from(document.querySelectorAll('img'));

		const useAtts = []

		for (const img of images) {

			const src = img.getAttribute('src');
			if (src && src.startsWith('cid:') && cidAttList) {

				const cid = src.replace(/^cid:/, '');
				const attCidIndex = cidAttList.findIndex(cidAtt => cidAtt.contentId.replace(/^<|>$/g, '') === cid);

				if (attCidIndex > -1) {
					const cidAtt = cidAttList[attCidIndex];
					img.setAttribute('src', '{{domain}}' + cidAtt.key);
					useAtts.push(cidAtt)
				}

			}

			r2domain = domainUtils.toOssDomain(r2domain)

			if (src && src.startsWith(r2domain + '/')) {
				img.setAttribute('src', src.replace(r2domain + '/', '{{domain}}'));
			}

		}

		useAtts.forEach(att => {
			att.type = attConst.type.EMBED
		})

		return document.toString();
	},

	selectById(c, emailId) {
		return orm(c).select().from(email).where(
			and(eq(email.emailId, emailId),
				eq(email.isDel, isDel.NORMAL)))
			.get();
	},

	async latest(c, params, userId) {
		let { emailId, accountId, allReceive } = params;
		allReceive = Number(allReceive);

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			if (!accountRow || accountRow.userId !== userId) throw new BizError(t('emptyAccountId'));
			allReceive = accountRow.allReceive;
		}

		const list = await orm(c).select({ ...emailListColumns }).from(email)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.folderId, 0),
					eq(email.userId, userId),
					eq(email.isDel, isDel.NORMAL),
					eq(account.isDel, isDel.NORMAL),
					allReceive ? undefined : eq(email.accountId, accountId),
					eq(email.type, emailConst.type.RECEIVE)
				))
			.orderBy(desc(email.emailId))
			.limit(50);

		await this.fillMissingSummaries(c, list);
		return list;
	},

	async physicsDelete(c, params) {
		let { emailIds } = params;
		emailIds = emailIds.split(',').map(Number);
		await attService.removeByEmailIds(c, emailIds);
		await starService.removeByEmailIds(c, emailIds);
		await orm(c).delete(email).where(inArray(email.emailId, emailIds)).run();
	},

	async physicsDeleteUserIds(c, userIds) {
		await attService.removeByUserIds(c, userIds);
		await orm(c).delete(email).where(inArray(email.userId, userIds)).run();
	},

	updateEmailStatus(c, params) {
		const { status, resendEmailId, message } = params;
		return orm(c).update(email).set({
			status: status,
			message: message
		}).where(eq(email.resendEmailId, resendEmailId)).returning().get();
	},

	userCounts(c, userIds) {
		return orm(c).select({
			userId: email.userId,
			receiveEmailCount: sql`count(*) FILTER (WHERE type = 0 AND is_del = 0)`.mapWith(Number).as('receiveEmailCount'),
			sendEmailCount: sql`count(*) FILTER (WHERE type = 1 AND is_del = 0)`.mapWith(Number).as('sendEmailCount'),
			delReceiveEmailCount: sql`count(*) FILTER (WHERE type = 0 AND is_del = 1)`.mapWith(Number).as('delReceiveEmailCount'),
			delSendEmailCount: sql`count(*) FILTER (WHERE type = 1 AND is_del = 1)`.mapWith(Number).as('delSendEmailCount')
		}).from(email).where(and(inArray(email.userId, userIds), ne(email.status, emailConst.status.SAVING)))
			.groupBy(email.userId).all();
	},

	async allList(c, params) {

		let { emailId, size, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate } = params;

		size = Number(size);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);

		if (type === undefined) {
			type = 'receive';
		}

		if (!Number.isSafeInteger(size) || size < 1) {
			size = 10;
		}

		if (size > 50) {
			size = 50;
		}

		const filters = this.allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, text, searchType, startDate, endDate });
		const db = orm(c);
		const listWhere = and(...filters);
		const query = db.select({ ...emailListColumns, userEmail: user.email })
			.from(email)
			.leftJoin(user, eq(email.userId, user.userId))
			.where(listWhere)
			.orderBy(timeSort ? asc(email.emailId) : desc(email.emailId))
			.limit(size);

		if (emailId) {
			const list = await query.all();
			await this.fillMissingSummaries(c, list);
			return { list };
		}

		const totalQuery = db.select({ total: count() }).from(email);
		if (userEmail || (text?.trim() && searchType === 'user')) {
			totalQuery.leftJoin(user, eq(email.userId, user.userId));
		}
		totalQuery.where(listWhere);
		const latestEmailQuery = db.select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email)
			.where(eq(email.type, emailConst.type.RECEIVE))
			.orderBy(desc(email.emailId)).limit(1);

		const [list, [totalRow], [latestEmail]] = await db.batch([query, totalQuery, latestEmailQuery]);
		await this.fillMissingSummaries(c, list);
		return {
			list,
			total: totalRow.total,
			latestEmail: latestEmail ?? { emailId: 0, accountId: 0, userId: 0 }
		};
	},

	async allEmailLatest(c, params) {

		const { emailId } = params;

		let list = await orm(c).select({ ...emailListColumns, userEmail: user.email }).from(email)
			.leftJoin(user, eq(email.userId, user.userId))
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.type, emailConst.type.RECEIVE)
				))
			.orderBy(desc(email.emailId))
			.limit(50);

		await this.fillMissingSummaries(c, list);
		return list;
	},

	async restoreByUserId(c, userId) {
		await orm(c).update(email).set({ isDel: isDel.NORMAL })
			.where(and(eq(email.userId, userId), eq(email.isDel, isDel.DELETE))).run();
	},

	async completeReceive(c, status, emailId) {
		return await orm(c).update(email).set({
			isDel: isDel.NORMAL,
			status: status
		}).where(eq(email.emailId, emailId)).returning().get();
	},

	async completeReceiveAll(c) {
		// 用 EXISTS 走 status=6 部分索引 + account 主键；避免 IN (SELECT account_id FROM account) 触发全盘扫描
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.RECEIVE}
			 WHERE status = ${emailConst.status.SAVING}
			   AND EXISTS (SELECT 1 FROM account WHERE account.account_id = email.account_id)`
		).run();
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.NOONE}
			 WHERE status = ${emailConst.status.SAVING}`
		).run();
	},

	async cleanTrash(c, days, syncDelete) {
		if (!Number.isSafeInteger(days) || days <= 0) return;
		const batchSize = 95;
		const cutoff = sql`CURRENT_TIMESTAMP - ${days} * INTERVAL '1 day'`;
		const expired = orm(c).select({ emailId: email.emailId }).from(email)
			.where(and(eq(email.isDel, emailConst.TRASH), lt(email.trashTime, cutoff)))
			.limit(batchSize);
		const filter = and(eq(email.isDel, emailConst.TRASH), lt(email.trashTime, cutoff), inArray(email.emailId, expired));
		while (true) {
			const count = await this.deleteFromTrash(c, filter, syncDelete);
			if (count < batchSize) break;
		}
	},

	async autoClean(c) {
		const { trashCleanDays, syncDelete, autoCleanDays, autoCleanExclude } = await settingService.query(c);
		await this.cleanTrash(c, trashCleanDays, syncDelete);
		const days = Number(autoCleanDays);

		if (!Number.isSafeInteger(days) || days <= 0) {
			return;
		}

		const cutoff = dayjs().subtract(days, 'day').toISOString();
		const excludeEmails = String(autoCleanExclude || '')
			.split(/[,，]/)
			.map(item => item.trim())
			.filter(Boolean);

		let excludeUserIds = [];
		if (excludeEmails.length) {
			const rows = await orm(c)
				.select({ userId: user.userId })
				.from(user)
				.where(sql`LOWER(${user.email}) IN (${sql.join(excludeEmails.map(email => sql`${email.toLowerCase()}`), sql`, `)})`)
				.all();
			excludeUserIds = rows.map(row => row.userId);
		}

		const batchSize = 95;

		while (true) {
			const conditions = [lt(email.createTime, cutoff)];
			if (excludeUserIds.length) {
				conditions.push(notInArray(email.userId, excludeUserIds));
			}

			const rows = await orm(c)
				.select({ emailId: email.emailId })
				.from(email)
				.where(and(...conditions))
				.limit(batchSize)
				.all();

			if (!rows.length) {
				break;
			}

			const emailIds = rows.map(row => row.emailId);
			await this.physicsDelete(c, { emailIds: emailIds.join(',') });

			if (rows.length < batchSize) {
				break;
			}
		}
	},

	async batchDelete(c, params) {
		let { sendName, sendEmail, toEmail, subject, startTime, endTime, type  } = params

		let right = type === 'left' || type === 'include'
		let left = type === 'include'

		const conditions = []

		if (sendName) {
			conditions.push(like(email.name,`${left ? '%' : ''}${sendName}${right ? '%' : ''}`))
		}

		if (subject) {
			conditions.push(like(email.subject,`${left ? '%' : ''}${subject}${right ? '%' : ''}`))
		}

		if (sendEmail) {
			conditions.push(like(email.sendEmail,`${left ? '%' : ''}${sendEmail}${right ? '%' : ''}`))
		}

		if (toEmail) {
			conditions.push(like(email.toEmail,`${left ? '%' : ''}${toEmail}${right ? '%' : ''}`))
		}

		if (startTime && endTime) {
			conditions.push(gte(email.createTime,`${startTime}`))
			conditions.push(lte(email.createTime,`${endTime}`))
		}

		if (conditions.length === 0) {
			return;
		}

		const emailIdsRow = await orm(c).select({emailId: email.emailId}).from(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).all();

		const emailIds = emailIdsRow.map(row => row.emailId);

		if (emailIds.length === 0){
			return;
		}

		await this.physicsDelete(c, { emailIds: emailIds.join(',') });
	},

	async physicsDeleteByAccountId(c, accountId) {
		await attService.removeByAccountId(c, accountId);
		await orm(c).delete(star).where(inArray(star.emailId, orm(c).select({ emailId: email.emailId }).from(email).where(eq(email.accountId, accountId)))).run();
		await orm(c).delete(email).where(eq(email.accountId, accountId)).run();
	},

	async read(c, params, userId) {
		const { emailIds } = params;
		const unread = params.unread === emailConst.unread.UNREAD ? emailConst.unread.UNREAD : emailConst.unread.READ;
		await orm(c).update(email).set({ unread }).where(and(
			eq(email.userId, userId), eq(email.type, emailConst.type.RECEIVE), inArray(email.emailId, emailIds)
		));
	},

	userMailFilter(userId, emailIds, state) {
		const ids = String(emailIds).split(',').map(Number).filter(Number.isSafeInteger);
		return and(eq(email.userId, userId), eq(email.isDel, state), inArray(email.emailId, ids));
	},

	async fillMissingSummaries(c, list) {
		const missing = list.filter(item => item.summary === null);
		if (!missing.length) return;

		const db = orm(c);
		const ids = [...new Set(missing.map(item => item.emailId))];
		const summaries = new Map();
		const updates = [];
		const batchSize = 10;
		for (let offset = 0; offset < ids.length; offset += batchSize) {
			const rows = await db.select({
				emailId: email.emailId,
				summary: email.summary,
				text: sql`CASE WHEN ${email.summary} IS NULL THEN ${email.text} END`,
				content: sql`CASE WHEN ${email.summary} IS NULL THEN ${email.content} END`
			}).from(email).where(inArray(email.emailId, ids.slice(offset, offset + batchSize)));

			for (const row of rows) {
				const summary = row.summary ?? this.toListText(row);
				summaries.set(row.emailId, summary);
				if (row.summary === null) {
					updates.push(db.update(email).set({ summary })
						.where(and(eq(email.emailId, row.emailId), isNull(email.summary))));
				}
			}
		}
		for (const item of missing) item.summary = summaries.get(item.emailId) ?? '';
		if (!updates.length) return;

		await db.batch(updates);
	}
};

export default emailService;
