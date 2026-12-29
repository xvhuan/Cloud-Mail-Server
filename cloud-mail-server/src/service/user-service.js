import folder from '../entity/folder';
import role from '../entity/role';
import BizError from '../error/biz-error';
import accountService from './account-service';
import orm from '../entity/orm';
import user from '../entity/user';
import account from '../entity/account';
import { getTableColumns, and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { isDel, roleConst, settingConst, userConst } from '../const/entity-const';
import kvConst from '../const/kv-const';
import KvConst from '../const/kv-const';
import cryptoUtils from '../utils/crypto-utils';
import emailService from './email-service';
import dayjs from 'dayjs';
import permService from './perm-service';
import roleService from './role-service';
import emailUtils from '../utils/email-utils';
import saltHashUtils from '../utils/crypto-utils';
import constant from '../const/constant';
import { t } from '../i18n/i18n'
import reqUtils from '../utils/req-utils';
import {oauth} from "../entity/oauth";
import oauthService from "./oauth-service";
import settingService from './setting-service';
import starService from './star-service';
import userContext from '../security/user-context';
import { domainMatchesList } from '../utils/domain-uitls.js';

const userService = {

	async loginUserInfo(c, userId) {
		const db = orm(c);
		const profile = db.select({
			userId: sql`${user.userId}`.as('profile_id'),
			email: sql`${user.email}`.as('profile_email'),
			sendCount: sql`${user.sendCount}`.as('profile_send_count'),
			type: user.type,
			account,
			role: {
				...getTableColumns(role),
				name: sql`${role.name}`.as('role_name'),
				createTime: sql`${role.createTime}`.as('role_create_time'),
				sort: sql`${role.sort}`.as('role_sort'),
				userId: sql`${role.userId}`.as('role_user_id')
			}
		}).from(user)
			.leftJoin(account, sql`LOWER(${account.email}) = LOWER(${user.email})`)
			.leftJoin(role, eq(role.roleId, user.type))
			.where(and(eq(user.userId, userId), eq(user.isDel, isDel.NORMAL)))
			.limit(1);

		const [[info], perms] = await db.batch([profile, permService.userPermKeysQuery(db, userId)]);
		if (!info?.account) {
			throw new BizError(t('authExpired'), 401);
		}

		const isAdmin = info.email === c.env.admin;
		return {
			...info,
			name: info.account.name,
			permKeys: isAdmin ? ['*'] : perms.map(perm => perm.permKey),
			role: isAdmin ? constant.ADMIN_ROLE : info.role,
			type: isAdmin ? 0 : info.type
		};
	},

	async resetPassword(c, params, userId) {

		const { password } = params;

		if (typeof password !== 'string' || password.length < 6) {
			throw new BizError(t('pwdMinLength'));
		}
		const { salt, hash } = await cryptoUtils.hashPassword(password);
		await orm(c).update(user).set({ password: hash, salt: salt }).where(eq(user.userId, userId)).run();

		// 个人设置改密：会话列表只留当前 uuid，其它设备下线。管理员改别人密码不走这里。
		if (userContext.getUserId(c) !== userId) {
			return;
		}

		const sessionToken = await userContext.getToken(c);
		await c.env.kv.updateJson(KvConst.AUTH_INFO + userId, constant.TOKEN_EXPIRE, current => {
			if (!current) return;
			current.tokens = current.tokens.filter(item => item === sessionToken);
			return current;
		});
	},

	selectByEmail(c, email) {
		return orm(c).select().from(user).where(
			and(
				sql`LOWER(${user.email}) = LOWER(${email})`,
				eq(user.isDel, isDel.NORMAL)))
			.get();
	},

	async createUserAccount(c, params, binding) {
		return c.env.db.transaction(async db => {
			const store = orm({ env: { db } });
			const { userId } = await store.insert(user).values(params).returning({ userId: user.userId }).get();
			await store.insert(account).values({ userId, email: params.email, name: emailUtils.getName(params.email) }).run();
			if (binding) {
				const linked = await store.update(oauth).set({ userId })
					.where(and(eq(oauth.oauthId, binding.oauthId), eq(oauth.userId, binding.userId)))
					.returning({ oauthId: oauth.oauthId }).get();
				if (!linked) throw new BizError(t('authExpired'), 401);
			}
			return userId;
		});
	},

	selectByEmailIncludeDel(c, email) {
		return orm(c).select().from(user).where(sql`LOWER(${user.email}) = LOWER(${email})`).get();
	},

	selectByIdIncludeDel(c, userId) {
		return orm(c).select().from(user).where(eq(user.userId, userId)).get();
	},

	selectById(c, userId) {
		return orm(c).select().from(user).where(
			and(
				eq(user.userId, userId),
				eq(user.isDel, isDel.NORMAL)))
			.get();
	},

	async delete(c, userId) {
		const { syncDelete } = await settingService.query(c);
		if (syncDelete === settingConst.syncDelete.OPEN) {
			await this.physicsDelete(c, { userIds: String(userId) });
			await c.env.kv.delete(kvConst.AUTH_INFO + userId)
			return;
		}
		await orm(c).update(user).set({ isDel: isDel.DELETE }).where(eq(user.userId, userId)).run();
		await c.env.kv.delete(kvConst.AUTH_INFO + userId)
	},

	async physicsDelete(c, params) {
		let { userIds } = params;
		userIds = userIds.split(',').map(Number);
		await orm(c).delete(folder).where(inArray(folder.userId, userIds)).run();
		await starService.removeByUserIds(c, userIds);
		await accountService.physicsDeleteByUserIds(c, userIds);
		await oauthService.deleteByUserIds(c, userIds);
		await orm(c).delete(user).where(inArray(user.userId, userIds)).run();
	},

	async list(c, params) {

		let { num, size, email, timeSort, status } = params;

		size = Number(size);
		num = Number(num);
		timeSort = Number(timeSort);
		params.isDel = Number(params.isDel);

		if (isNaN(size)) {
			size = 50;
		}

		if (isNaN(num)) {
			num = 1;
		}

		if (size > 50) {
			size = 50;
		}

		num = (num - 1) * size;

		const conditions = [];

		if (status > -1) {
			conditions.push(eq(user.status, status));
			conditions.push(eq(user.isDel, isDel.NORMAL));
		}


		if (email) {
			conditions.push(sql`LOWER(${user.email}) LIKE LOWER(${'%'+ email + '%'})`);
		}


		if (params.isDel) {
			conditions.push(eq(user.isDel, params.isDel));
		}


		const { password, salt, ...profile } = getTableColumns(user);
		const query = orm(c).select({
			...profile,
			username: oauth.username,
			trustLevel: oauth.trustLevel,
			avatar: oauth.avatar,
			name: oauth.name,
			platform: sql`CASE ${oauth.platform} WHEN 0 THEN 'linuxdo' WHEN 1 THEN 'github' WHEN 2 THEN 'google' END`
		}).from(user).leftJoin(oauth, eq(oauth.userId, user.userId))
			.where(and(...conditions));


		if (timeSort) {
			query.orderBy(asc(user.userId));
		} else {
			query.orderBy(desc(user.userId));
		}

		const [list, [{ total }]] = await orm(c).batch([
			query.limit(size).offset(num),
			orm(c).select({ total: count() }).from(user).where(and(...conditions))
		]);
		if (!list.length) return { list, total };
		const userIds = list.map(row => row.userId);
		const types = [...new Set(list.map(row => row.type))];
		const [mailCounts, accountCounts, roleList] = await Promise.all([
			emailService.userCounts(c, userIds),
			accountService.userCounts(c, userIds),
			roleService.selectByIdsHasPermKey(c, types, 'email:send')
		]);
		const mailByUser = new Map(mailCounts.map(row => [row.userId, row]));
		const accountsByUser = new Map(accountCounts.map(row => [row.userId, row]));
		for (const user of list) {
			const mail = mailByUser.get(user.userId);
			const accounts = accountsByUser.get(user.userId);
			user.receiveEmailCount = mail?.receiveEmailCount ?? 0;
			user.sendEmailCount = mail?.sendEmailCount ?? 0;
			user.accountCount = accounts?.accountCount ?? 0;
			user.delReceiveEmailCount = mail?.delReceiveEmailCount ?? 0;
			user.delSendEmailCount = mail?.delSendEmailCount ?? 0;
			user.delAccountCount = accounts?.delAccountCount ?? 0;

			const roleIndex = roleList.findIndex(roleRow => user.type === roleRow.roleId);
			let sendAction = {};

			if (roleIndex > -1) {
				sendAction.sendType = roleList[roleIndex].sendType;
				sendAction.sendCount = roleList[roleIndex].sendCount;
				sendAction.hasPerm = true;
			} else {
				sendAction.hasPerm = false;
			}

			if (user.email === c.env.admin) {
				sendAction.sendType = constant.ADMIN_ROLE.sendType;
				sendAction.sendCount = constant.ADMIN_ROLE.sendCount;
				sendAction.hasPerm = true;
				user.type = 0
			}

			user.sendAction = sendAction;
		}

		return { list, total };
	},

	async updateUserInfo(c, userId, recordCreateIp = false) {



		const activeIp = reqUtils.getIp(c);

		const {os, browser, device} = reqUtils.getUserAgent(c);

		const params = {
			os,
			browser,
			device,
			activeIp,
			activeTime: dayjs().format('YYYY-MM-DD HH:mm:ss')
		};

		if (recordCreateIp) {
			params.createIp = activeIp;
		}

		await orm(c)
			.update(user)
			.set(params)
			.where(eq(user.userId, userId))
			.run();
	},

	async setPwd(c, params) {

		const { password, userId } = params;
		await this.resetPassword(c, { password }, userId);
		await c.env.kv.delete(KvConst.AUTH_INFO + userId);
	},

	async setStatus(c, params) {

		const { status, userId } = params;

		await orm(c)
			.update(user)
			.set({ status })
			.where(eq(user.userId, userId))
			.run();

		if (status === userConst.status.BAN) {
			await c.env.kv.delete(KvConst.AUTH_INFO + userId);
		}
	},

	async setType(c, params) {

		const { type, userId } = params;

		const roleRow = await roleService.selectById(c, type);

		if (!roleRow) {
			throw new BizError(t('roleNotExist'));
		}

		await orm(c)
			.update(user)
			.set({ type })
			.where(eq(user.userId, userId))
			.run();

	},

	async incrUserSendCount(c, quantity, userId) {
		await orm(c).update(user).set({
			sendCount: sql`${user.sendCount}
	  +
	  ${quantity}`
		}).where(eq(user.userId, userId)).run();
	},

	async initAdmin(c) {
		const email = c.env.admin;
		const password = c.env.password;

		if (!email || !password) {
			return;
		}

		const exist = await userService.selectByEmailIncludeDel(c, email);
		if (exist) {
			return;
		}

		const role = await roleService.selectDefaultRole(c);
		const { salt, hash } = await cryptoUtils.hashPassword(password);
		await c.env.db.prepare(`
			WITH created AS (
				INSERT INTO "user" (email, type, password, salt, active_time)
				VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
				ON CONFLICT DO NOTHING RETURNING user_id, email
			)
			INSERT INTO account (email, name, user_id)
			SELECT email, ?, user_id FROM created
		`).bind(email, role?.roleId || 1, hash, salt, emailUtils.getName(email)).run();
	},

	async add(c, params) {

		let { email, type, password } = params;
		const { domainList } = await settingService.query(c);

		if (!domainMatchesList(domainList, emailUtils.getDomain(email))) {
			throw new BizError(t('notEmailDomain'));
		}

		if (password.length < 6) {
			throw new BizError(t('pwdMinLength'));
		}

		const accountRow = await accountService.selectByEmailIncludeDel(c, email);

		if (accountRow && accountRow.isDel === isDel.DELETE) {
			throw new BizError(t('isDelUser'));
		}

		if (accountRow) {
			throw new BizError(t('isRegAccount'));
		}

		let role;
		if (type === undefined) {
			role = await roleService.selectDefaultRole(c);
			type = role?.roleId;
		} else {
			role = await roleService.selectById(c, type);
		}

		if (!role) {
			throw new BizError(t('roleNotExist'));
		}

		const { salt, hash } = await saltHashUtils.hashPassword(password);

		const userId = await this.createUserAccount(c, { email, password: hash, salt, type });

		await userService.updateUserInfo(c, userId, true);

	},

	async resetDaySendCount(c) {
		// 仅 UTC 0 点执行，便于配合每小时 cron
		if (new Date().getUTCHours() !== 0) {
			return;
		}
		const roleList = await roleService.selectByIdsAndSendType(c, 'email:send', roleConst.sendType.DAY);
		const roleIds = roleList.map(action => action.roleId);
		await orm(c).update(user).set({ sendCount: 0 }).where(inArray(user.type, roleIds)).run();
	},

	async resetSendCount(c, params) {
		await orm(c).update(user).set({ sendCount: 0 }).where(eq(user.userId, params.userId)).run();
	},

	async restore(c, params) {
		const { userId, type } = params
		await orm(c)
			.update(user)
			.set({ isDel: isDel.NORMAL })
			.where(eq(user.userId, userId))
			.run();
		const userRow = await this.selectById(c, userId);
		await accountService.restoreByEmail(c, userRow.email);

		if (type) {
			await emailService.restoreByUserId(c, userId);
			await accountService.restoreByUserId(c, userId);
		}

	},

	listByRegKeyId(c, regKeyId) {
		return orm(c)
			.select({email: user.email,createTime: user.createTime})
			.from(user)
			.where(eq(user.regKeyId, regKeyId))
			.orderBy(desc(user.userId))
			.all();
	}
};

export default userService;
