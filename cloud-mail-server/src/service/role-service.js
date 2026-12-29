import role from '../entity/role';
import orm from '../entity/orm';
import { eq, asc, inArray, and, exists, or, sql } from 'drizzle-orm';
import BizError from '../error/biz-error';
import rolePerm from '../entity/role-perm';
import perm from '../entity/perm';
import { permConst, roleConst } from '../const/entity-const';
import regKey from '../entity/reg-key';
import user from '../entity/user';
import verifyUtils from '../utils/verify-utils';
import { t } from '../i18n/i18n.js';
import emailUtils from '../utils/email-utils';
import { domainMatchesList } from '../utils/domain-uitls.js';

function validateFolderCount(count) {
	if (count !== undefined && (!Number.isSafeInteger(count) || count < 0 || count > 99999)) {
		throw new BizError(t('invalidFolderCount'));
	}
}

const roleService = {

	async add(c, params, userId) {
		validateFolderCount(params.folderCount);

		let { name, permIds, banEmail, availDomain } = params;

		if (!name) {
			throw new BizError(t('emptyRoleName'));
		}


		const notEmailIndex = banEmail.findIndex(item => (!verifyUtils.isEmail(item) && !verifyUtils.isDomain(item)) && item !== "*");

		if (notEmailIndex > -1) {
			throw new BizError(t('notEmail'));
		}

		banEmail = banEmail.join(',');

		availDomain = availDomain.join(',');

		await c.env.db.transaction(async db => {
			const store = orm({ env: { db } });
			const roleRow = await store.insert(role).values({ ...params, banEmail, availDomain, userId }).returning().get();
			if (permIds.length) {
				await store.insert(rolePerm).values(permIds.map(permId => ({ permId, roleId: roleRow.roleId }))).run();
			}
		});
	},

	async roleList(c) {

		const roleList = await orm(c).select().from(role).orderBy(asc(role.sort)).all();
		const permList = await orm(c).select({ permId: perm.permId, roleId: rolePerm.roleId }).from(rolePerm)
			.leftJoin(perm, eq(perm.permId, rolePerm.permId))
			.where(eq(perm.type, permConst.type.BUTTON)).all();

		roleList.forEach(role => {
			role.banEmail = role.banEmail.split(",").filter(item => item !== "");
			role.availDomain = role.availDomain.split(",").filter(item => item !== "");
			role.permIds = permList.filter(perm => perm.roleId === role.roleId).map(perm => perm.permId);
		});

		return roleList;
	},

	async setRole(c, params) {
		validateFolderCount(params.folderCount);

		const { name, permIds, roleId, banEmail, availDomain, isDefault, ...fields } = params;
		if (!name) throw new BizError(t('emptyRoleName'));
		if (banEmail.some(item => item !== '*' && !verifyUtils.isEmail(item) && !verifyUtils.isDomain(item))) {
			throw new BizError(t('notEmail'));
		}

		await c.env.db.transaction(async db => {
			const store = orm({ env: { db } });
			const updated = await store.update(role).set({
				...fields, name, banEmail: banEmail.join(','), availDomain: availDomain.join(',')
			}).where(eq(role.roleId, roleId)).returning({ roleId: role.roleId }).get();
			if (!updated) throw new BizError(t('roleNotExist'));
			await store.delete(rolePerm).where(eq(rolePerm.roleId, roleId)).run();
			if (permIds.length) await store.insert(rolePerm).values(permIds.map(permId => ({ permId, roleId }))).run();
		});
	},

	async delete(c, { roleId }) {
		const db = orm(c);
		const target = eq(role.roleId, roleId);
		const defaultRole = db.select({ id: role.roleId }).from(role)
			.where(eq(role.isDefault, roleConst.isDefault.OPEN)).limit(1);

		const removable = and(target, eq(role.isDefault, roleConst.isDefault.CLOSE), exists(defaultRole));
		const canDelete = exists(db.select({ id: role.roleId }).from(role).where(removable));
		const results = await db.batch([
			db.select({ isDefault: role.isDefault }).from(role).where(target),
			db.update(user).set({ type: sql`${defaultRole}` }).where(and(eq(user.type, roleId), canDelete)),
			db.delete(regKey).where(and(eq(regKey.roleId, roleId), canDelete)),
			db.delete(rolePerm).where(and(eq(rolePerm.roleId, roleId), canDelete)),
			db.delete(role).where(removable).returning({ id: role.roleId })
		]);

		const [current] = results[0];
		if (!current) throw new BizError(t('notExist'));
		if (current.isDefault) throw new BizError(t('delDefRole'));
		if (!results.at(-1).length) throw new BizError(t('roleNotExist'));
	},

	roleSelectUse(c) {
		return orm(c).select({ name: role.name, roleId: role.roleId, isDefault: role.isDefault }).from(role).orderBy(asc(role.sort)).all();
	},

	async selectDefaultRole(c) {
		return await orm(c).select().from(role).where(eq(role.isDefault, roleConst.isDefault.OPEN)).get();
	},

	async setDefault(c, { roleId }) {
		const db = orm(c);
		const target = eq(role.roleId, roleId);
		const { OPEN, CLOSE } = roleConst.isDefault;

		const updated = await db.update(role).set({
			isDefault: sql`CASE WHEN ${target} THEN ${OPEN} ELSE ${CLOSE} END`
		}).where(and(
			or(target, eq(role.isDefault, OPEN)),
			exists(db.select({ id: role.roleId }).from(role).where(target))
		)).returning({ id: role.roleId });

		if (!updated.length) throw new BizError(t('roleNotExist'));
	},

	selectById(c, roleId) {
		return orm(c).select().from(role).where(eq(role.roleId, roleId)).get();
	},

	selectByIdsHasPermKey(c, types, permKey) {
		return orm(c).select({ roleId: role.roleId, sendType: role.sendType, sendCount: role.sendCount }).from(perm)
			.leftJoin(rolePerm, eq(perm.permId, rolePerm.permId))
			.leftJoin(role, eq(role.roleId, rolePerm.roleId))
			.where(and(eq(perm.permKey, permKey), inArray(role.roleId, types))).all();
	},

	selectByIdsAndSendType(c, permKey, sendType) {
		return orm(c).select({ roleId: role.roleId }).from(perm)
			.leftJoin(rolePerm, eq(perm.permId, rolePerm.permId))
			.leftJoin(role, eq(role.roleId, rolePerm.roleId))
			.where(and(eq(perm.permKey, permKey), eq(role.sendType, sendType))).all();
	},

	selectByUserId(c, userId) {
		return orm(c).select(role).from(user).leftJoin(role, eq(role.roleId, user.type)).where(eq(user.userId, userId)).get();
	},

	hasAvailDomainPerm(availDomain, email) {

		availDomain = availDomain.split(',').filter(item => item !== '');

		if (availDomain.length === 0) {
			return true
		}

		const domain = emailUtils.getDomain(email.toLowerCase());
		const availIndex = availDomain.findIndex(item => domainMatchesList([item], domain));

		return availIndex > -1
	},

	selectByName(c, roleName) {
		return orm(c).select().from(role).where(eq(role.name, roleName)).get();
	},

	selectByUserIds(c, userIds) {

		if (!userIds || userIds.length === 0) {
			return [];
		}

		return orm(c).select({ ...role, userId: user.userId }).from(user).leftJoin(role, eq(role.roleId, user.type)).where(inArray(user.userId, userIds)).all();

	},

	isBanEmail(banEmail, fromEmail) {

		banEmail = banEmail.split(',').filter(item => item !== '');

		if (banEmail.includes('*')) {
			return true;
		}

		for (const item of banEmail) {

			if (verifyUtils.isDomain(item)) {

				const banDomain = item.toLowerCase();
				const receiveDomain = emailUtils.getDomain(fromEmail.toLowerCase());

				if (banDomain === receiveDomain) {
					return true;
				}

			} else {

				if (item.toLowerCase() === fromEmail.toLowerCase()) {

					return true;

				}

			}

		}

		return false;
	}
};

export default roleService;
