import orm from '../entity/orm';
import folder from '../entity/folder';
import email from '../entity/email';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { isDel } from '../const/entity-const';
import BizError from '../error/biz-error';
import { t } from '../i18n/i18n';

function withFolders(c, userId, work) {
	return c.env.db.transaction(async db => {
		await db.prepare('SELECT user_id FROM "user" WHERE user_id = ? FOR UPDATE').bind(userId).run();
		return work(orm({ env: { db } }), db);
	});
}

const folderService = {
	list(c, userId) {
		return orm(c).select({ folderId: folder.folderId, name: folder.name }).from(folder)
			.where(eq(folder.userId, userId)).orderBy(asc(folder.sort), asc(folder.folderId)).all();
	},

	async save(c, userId, name, folderId) {
		if (typeof name !== 'string' || !name.trim()) {
			throw new BizError(t('folderNameRequired'));
		}
		name = name.trim();
		if ([...name].length > 50) {
			throw new BizError(t('folderNameTooLong'));
		}
		return withFolders(c, userId, async (store, db) => {
			const duplicate = await store.select({ folderId: folder.folderId }).from(folder)
				.where(and(eq(folder.userId, userId), sql`LOWER(${folder.name}) = LOWER(${name})`)).get();
			if (duplicate && duplicate.folderId !== folderId) throw new BizError(t('folderDuplicate'));
			if (folderId !== undefined) {
				const updated = await store.update(folder).set({ name })
					.where(this.ownedFolder(userId, folderId)).returning({ folderId: folder.folderId }).get();
				if (!updated) throw new BizError(t('folderMissing'));
				return;
			}
			const added = await db.prepare(`INSERT INTO folder (user_id, name, sort)
				SELECT u.user_id, ?, COALESCE(MAX(f.sort), 0) + 1
				FROM "user" u LEFT JOIN "role" r ON r.role_id = u.type
				LEFT JOIN folder f ON f.user_id = u.user_id
				WHERE u.user_id = ? GROUP BY u.user_id, r.folder_count
				HAVING u.email = ? OR r.folder_count = 0 OR COUNT(f.folder_id) < r.folder_count
				RETURNING folder_id`).bind(name, userId, c.env.admin).first();
			if (!added) throw new BizError(t('folderLimit'), 403);
			return added.folder_id;
		});
	},

	async sort(c, userId, { folderId, direction }) {
		if (!['up', 'down'].includes(direction)) throw new BizError(t('folderInvalid'));
		await withFolders(c, userId, async store => {
			const rows = await store.select().from(folder).where(eq(folder.userId, userId)).orderBy(asc(folder.sort));
			const index = rows.findIndex(row => row.folderId === folderId);
			const neighbor = rows[index + (direction === 'up' ? -1 : 1)];
			if (index < 0 || !neighbor) return;
			await store.update(folder).set({ sort: neighbor.sort }).where(this.ownedFolder(userId, folderId));
			await store.update(folder).set({ sort: rows[index].sort }).where(this.ownedFolder(userId, neighbor.folderId));
		});
	},

	async delete(c, userId, folderId) {
		await withFolders(c, userId, async store => {
			const owned = this.ownedFolder(userId, folderId);
			await store.update(email).set({ folderId: 0 }).where(and(eq(email.userId, userId), eq(email.folderId, folderId)));
			await store.delete(folder).where(owned);
		});
	},

	async move(c, userId, { folderId, emailIds }) {
		if (!Number.isSafeInteger(folderId) || folderId < 0 || !Array.isArray(emailIds) ||
			!emailIds.length || emailIds.length > 95 || !emailIds.every(Number.isSafeInteger)) {
			throw new BizError(t('folderInvalid'));
		}
		return withFolders(c, userId, async store => {
			if (folderId && !await store.select().from(folder).where(this.ownedFolder(userId, folderId)).get()) {
				throw new BizError(t('folderInvalid'));
			}
			const moved = await store.update(email).set({ folderId }).where(and(
				eq(email.userId, userId), eq(email.isDel, isDel.NORMAL), inArray(email.emailId, emailIds)
			)).returning({ emailId: email.emailId }).all();
			if (!moved.length) throw new BizError(t('folderInvalid'));
			return moved.map(row => row.emailId);
		});
	},

	ownedFolder(userId, folderId) {
		if (!Number.isSafeInteger(folderId) || folderId <= 0) {
			throw new BizError(t('folderInvalid'));
		}
		return and(eq(folder.userId, userId), eq(folder.folderId, folderId));
	}
};

export default folderService;
