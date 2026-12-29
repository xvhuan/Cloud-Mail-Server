import { getWsUser } from '../websocket/auth';
import domainUtils from '../utils/domain-uitls';
import KvConst from '../const/kv-const';
import settingEntity from '../entity/setting';
import orm from '../entity/orm';
import {verifyRecordType} from '../const/entity-const';
import fileUtils from '../utils/file-utils';
import r2Service from './r2-service';
import constant from '../const/constant';
import BizError from '../error/biz-error';
import {t} from '../i18n/i18n'
import verifyRecordService from './verify-record-service';
import { formatDomainList, isValidDomainName, normalizeDomainList, resolveActiveDomainList } from '../utils/domain-uitls.js';

export function normalizeSmtpSettingParams(params, currentSetting = {}) {
	const nextParams = { ...params };

	if (typeof nextParams.smtpRequireAuth === 'boolean') {
		nextParams.smtpRequireAuth = nextParams.smtpRequireAuth ? 1 : 0;
	}

	if (typeof nextParams.smtpEnableStarttls === 'boolean') {
		nextParams.smtpEnableStarttls = nextParams.smtpEnableStarttls ? 1 : 0;
	}

	if (typeof nextParams.smtpSecureEnabled === 'boolean') {
		nextParams.smtpSecureEnabled = nextParams.smtpSecureEnabled ? 1 : 0;
	}

	if (typeof nextParams.smtpAuthUser === 'string') {
		nextParams.smtpAuthUser = nextParams.smtpAuthUser.trim();
	}

	if (typeof nextParams.smtpTlsKeyPath === 'string') {
		nextParams.smtpTlsKeyPath = nextParams.smtpTlsKeyPath.trim();
	}

	if (typeof nextParams.smtpTlsCertPath === 'string') {
		nextParams.smtpTlsCertPath = nextParams.smtpTlsCertPath.trim();
	}

	if (nextParams.smtpSecurePort !== undefined) {
		const parsed = Number(nextParams.smtpSecurePort);
		if (Number.isFinite(parsed) && parsed > 0) {
			nextParams.smtpSecurePort = Math.trunc(parsed);
		} else {
			delete nextParams.smtpSecurePort;
		}
	}

	if (typeof nextParams.smtpAuthPass === 'string') {
		if (!nextParams.smtpAuthPass) {
			delete nextParams.smtpAuthPass;
		} else if (nextParams.smtpAuthPass === currentSetting.smtpAuthPass) {
			delete nextParams.smtpAuthPass;
		}
	}

	return nextParams;
}

const settingService = {
	maskSecret(value, visible = 12) {
		if (!value) return null;
		const revealCount = Math.max(0, Math.min(visible, value.length - 6));
		if (revealCount <= 0) return '******';
		return `${value.slice(0, revealCount)}******`;
	},

	applyDomainSettings(settingRow, envDomain = []) {
		const domainList = resolveActiveDomainList(settingRow?.domainListRaw, envDomain);

		if (domainList.length === 0) {
			throw new BizError(t('noDomainVariable'));
		}

		if (settingRow) {
			settingRow.domainList = formatDomainList(domainList);
		}

		return domainList;
	},

	async refresh(c) {
		const settingRow = await orm(c).select().from(settingEntity).get();
		if (!settingRow) {
			return;
		}
		settingRow.resendTokens = JSON.parse(settingRow.resendTokens);
		const activeDomainList = this.applyDomainSettings(settingRow, c.env?.domain);
		if (c.env) {
			c.env.domain = activeDomainList;
		}
		c.set('setting', settingRow);
		await c.env.kv.put(KvConst.SETTING, JSON.stringify(settingRow));
	},

	async query(c) {

		if (c.get?.('setting')) {
			return c.get('setting')
		}

		let setting = await c.env.kv.get(KvConst.SETTING, { type: 'json' });

		if (setting?.trashCleanDays === undefined) {
			const dbSetting = await orm(c).select().from(settingEntity).get();
			if (!dbSetting) {
				throw new BizError('数据库未初始化 Database not initialized.');
			}
			dbSetting.resendTokens = JSON.parse(dbSetting.resendTokens || '{}');
			setting = dbSetting;
			await c.env.kv.put(KvConst.SETTING, JSON.stringify(setting));
		}

		const activeDomainList = this.applyDomainSettings(setting, c.env?.domain);
		c.env.domain = activeDomainList;


		if (setting.r2Domain === '/api/oss') setting.r2Domain = '';
		setting.linuxdoClientId ||= c.env.linuxdo_client_id;
		setting.linuxdoClientSecret ||= c.env.linuxdo_client_secret;
		setting.linuxdoCallbackUrl = c.env.linuxdo_callback_url;
		setting.linuxdoSwitch ??= c.env.linuxdo_switch ? 0 : 1;
		setting.projectLink = c.env.project_link !== false;
		setting.autoRefresh = setting.autoRefresh === 1 ? 1 : 2;
		setting.emailPrefixFilter = setting.emailPrefixFilter.split(",").filter(Boolean);

		c.set?.('setting', setting);
		return setting;
	},

	async get(c, showSiteKey = false) {

		const [raw, recordList] = await Promise.all([
			this.query(c),
			verifyRecordService.selectListByIP(c)
		]);


		const settingRow = structuredClone(raw);
		for (const key of ['tgBotToken', 'linuxdoClientSecret', 'googleClientSecret', 'githubClientSecret', 'webhookSecret']) {
			settingRow[key] = this.maskSecret(settingRow[key], 4);
		}
		settingRow.sendProvider = c.env.sendProvider || 'smtp';
		settingRow.hasCfEmail = c.env.sendProvider === 'cloudflare' && !!c.env.cfEmailToken && !!c.env.cfAccountId;
		if (!showSiteKey) {
			settingRow.siteKey = settingRow.siteKey ? `${settingRow.siteKey.slice(0, 6)}******` : null;
		}

		settingRow.secretKey = settingRow.secretKey ? `${settingRow.secretKey.slice(0, 6)}******` : null;
		settingRow.permanentToken = this.maskSecret(settingRow.permanentToken);
		settingRow.smtpAuthPass = this.maskSecret(settingRow.smtpAuthPass, 4);

		Object.keys(settingRow.resendTokens).forEach(key => {
			settingRow.resendTokens[key] = `${settingRow.resendTokens[key].slice(0, 12)}******`;
		});

		settingRow.s3AccessKey = settingRow.s3AccessKey ? `${settingRow.s3AccessKey.slice(0, 12)}******` : null;
		settingRow.s3SecretKey = settingRow.s3SecretKey ? `${settingRow.s3SecretKey.slice(0, 12)}******` : null;
		settingRow.hasR2 = !!c.env.r2

		let regVerifyOpen = false
		let addVerifyOpen = false

		recordList.forEach(row => {
			if (row.type === verifyRecordType.REG) {
				regVerifyOpen = row.count >= settingRow.regVerifyCount
			}
			if (row.type === verifyRecordType.ADD) {
				addVerifyOpen = row.count >= settingRow.addVerifyCount
			}
		})

		settingRow.regVerifyOpen = regVerifyOpen
		settingRow.addVerifyOpen = addVerifyOpen
		settingRow.loginVerifyOpen = recordList.some(row => row.type === verifyRecordType.LOGIN && row.count >= settingRow.loginVerifyCount);

		settingRow.storageType = await r2Service.storageType(c);

		return settingRow;
	},

	async set(c, params) {
		const days = params.trashCleanDays;
		if (days !== undefined && (!Number.isSafeInteger(days) || days < 0 || days > 3650)) {
			throw new BizError(t('invalidTrashCleanDays'));
		}
		const settingData = await this.query(c);
		for (const key of ['tgBotToken', 'permanentToken', 'smtpAuthPass', 'linuxdoClientSecret', 'googleClientSecret', 'githubClientSecret', 'webhookSecret']) {
			if (params[key] === null || params[key]?.endsWith('******')) delete params[key];
		}
		if (Array.isArray(params.aiCodeFilter)) params.aiCodeFilter = params.aiCodeFilter.join(',');
		if (params.webhookUrl) {
			const url = new URL(domainUtils.toOssDomain(params.webhookUrl));
			if (!['http:', 'https:'].includes(url.protocol) || !isValidDomainName(url.hostname)) throw new BizError(t('notExistDomain'));
			params.webhookUrl = url.href;
		}
		if (params.webhookRetry !== undefined) params.webhookRetry = Math.max(0, Math.min(5, Number(params.webhookRetry) || 0));
		if (params.loginVerifyCount !== undefined && (!Number.isSafeInteger(params.loginVerifyCount) || params.loginVerifyCount < 1)) params.loginVerifyCount = 1;
		let resendTokens = { ...settingData.resendTokens, ...params.resendTokens };
		Object.keys(resendTokens).forEach(domain => {
			if (!resendTokens[domain]) delete resendTokens[domain];
		});

		if (Object.hasOwn(params, 'domainList')) {
			const normalizedDomainList = normalizeDomainList(params.domainList, { allowWildcard: true });
			if (normalizedDomainList.length === 0) {
				throw new BizError(t('noDomainVariable'));
			}
			const invalidDomain = normalizedDomainList.find((item) => !isValidDomainName(item, { allowWildcard: true }));
			if (invalidDomain) {
				throw new BizError(t('notExistDomain'));
			}
			params.domainListRaw = JSON.stringify(normalizedDomainList);
			delete params.domainList;
		}

		if (Array.isArray(params.emailPrefixFilter)) {
			params.emailPrefixFilter = params.emailPrefixFilter + '';
		}

		if (typeof params.permanentToken === 'string') {
			params.permanentToken = params.permanentToken.trim();
		}

		params = normalizeSmtpSettingParams(params, settingData);

		params.resendTokens = JSON.stringify(resendTokens);
		await orm(c).update(settingEntity).set({ ...params }).returning().get();
		await this.refresh(c);
		if (c.env.smtpController?.applySettings) {
			await c.env.smtpController.applySettings(await this.query(c));
		}
	},

	async deleteBackground(c) {

		const { background } = await this.query(c);
		if (!background) return

		if (background.startsWith('http')) {
			await orm(c).update(settingEntity).set({ background: '' }).run();
			await this.refresh(c)
			return;
		}

		if (background) {
			await r2Service.delete(c,background)
			await orm(c).update(settingEntity).set({ background: '' }).run();
			await this.refresh(c)
		}
	},

	async setBackground(c, params) {

		let { background } = params

		await this.deleteBackground(c);

		if (background && !background.startsWith('http')) {

			const file = fileUtils.base64ToFile(background)

			const arrayBuffer = await file.arrayBuffer();
			background = constant.BACKGROUND_PREFIX + await fileUtils.getBuffHash(arrayBuffer) + fileUtils.getExtFileName(file.name);


			await r2Service.putObj(c, background, arrayBuffer, {
				contentType: file.type,
				cacheControl: `public, max-age=31536000, immutable`,
				contentDisposition: `inline; filename="${file.name}"`
			});

		}

		await orm(c).update(settingEntity).set({ background }).run();
		await this.refresh(c);
		return background;
	},


	async setBlacklist(c, params) {
		const { blackSubject, blackContent, blackFrom  } = params
		await orm(c).update(settingEntity).set({ blackSubject, blackContent, blackFrom }).run();
		await this.refresh(c);
		return this.get(c);
	},

	async websiteConfig(c) {

		const settingRow = await this.get(c, true);
		const jwt = c.req.header(constant.TOKEN_HEADER);
		const token = settingRow.loginDomain === 1 && jwt?.includes('.') && await getWsUser(c.env, jwt);

		return {
			register: settingRow.register,
			trashCleanDays: settingRow.trashCleanDays,
			title: settingRow.title,
			manyEmail: settingRow.manyEmail,
			addEmail: settingRow.addEmail,
			autoRefresh: settingRow.autoRefresh,
			addEmailVerify: settingRow.addEmailVerify,
			registerVerify: settingRow.registerVerify,
			loginVerify: settingRow.loginVerify,
			send: settingRow.send,
			r2Domain: settingRow.r2Domain,
			siteKey: settingRow.siteKey,
			background: settingRow.background,
			loginOpacity: settingRow.loginOpacity,
			domainList: settingRow.loginDomain === 1 && !token ? [] : settingRow.domainList,
			regKey: settingRow.regKey,
			regVerifyOpen: settingRow.regVerifyOpen,
			addVerifyOpen: settingRow.addVerifyOpen,
			loginVerifyOpen: settingRow.loginVerifyOpen,
			noticeTitle: settingRow.noticeTitle,
			noticeContent: settingRow.noticeContent,
			noticeType: settingRow.noticeType,
			noticeDuration: settingRow.noticeDuration,
			noticePosition: settingRow.noticePosition,
			noticeWidth: settingRow.noticeWidth,
			noticeOffset: settingRow.noticeOffset,
			notice: settingRow.notice,
			loginDomain: settingRow.loginDomain,
			linuxdoClientId: settingRow.linuxdoClientId,
			linuxdoCallbackUrl: settingRow.linuxdoCallbackUrl,
			linuxdoSwitch: settingRow.linuxdoSwitch,
			githubClientId: settingRow.githubClientId,
			githubSwitch: settingRow.githubSwitch,
			googleClientId: settingRow.googleClientId,
			googleSwitch: settingRow.googleSwitch,
			minEmailPrefix: settingRow.minEmailPrefix,
			projectLink: settingRow.projectLink
		};
	},

};

export default settingService;
