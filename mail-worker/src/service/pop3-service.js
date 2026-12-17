import orm from '../entity/orm';
import email from '../entity/email';
import accountService from './account-service';
import userService from './user-service';
import BizError from '../error/biz-error';
import { and, eq } from 'drizzle-orm';
import { emailConst, isDel } from '../const/entity-const';

function toInt(value, defaultValue = 0) {
	const num = Number(value);
	return Number.isFinite(num) ? num : defaultValue;
}

function normalizeAccount(accountRow) {
	return {
		accountId: accountRow.accountId,
		userId: accountRow.userId,
		email: accountRow.email,
		name: accountRow.name || '',
		popSecretTime: accountRow.popSecretTime || null
	};
}

function escapeHeader(value = '') {
	return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeBase64Utf8(str) {
	const bytes = new TextEncoder().encode(str);
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}

function encodeHeader(value = '') {
	value = escapeHeader(value);
	if (!value) return '';
	return /^[\x20-\x7E]*$/.test(value) ? value : `=?UTF-8?B?${encodeBase64Utf8(value)}?=`;
}

function formatAddress(address = '', name = '') {
	address = escapeHeader(address);
	name = escapeHeader(name);
	if (!address) return '';
	return name ? `${encodeHeader(name)} <${address}>` : address;
}

function parseJsonArray(value) {
	if (!value) return [];
	try {
		const arr = JSON.parse(value);
		return Array.isArray(arr) ? arr : [];
	} catch (e) {
		return [];
	}
}

function formatAddressList(value) {
	const arr = Array.isArray(value) ? value : parseJsonArray(value);
	return arr.map(item => formatAddress(item.address || item.email || '', item.name || '')).filter(Boolean).join(', ');
}

function getDomain(address = '') {
	const parts = String(address).split('@');
	return parts.length === 2 ? parts[1] : 'localhost';
}

function makeBoundary(prefix, id) {
	return `----=_CloudMail_${prefix}_${id}_${crypto.randomUUID()}`;
}

function normalizeBody(value = '') {
	return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

// D1 calculates the normalized body size without sending full bodies to the
// list endpoint. The boundary uses a fixed-length UUID, so the synthetic
// one-byte body placeholders give the same header/MIME overhead as RETR.
function normalizedOctets(column) {
	return `length(CAST(replace(replace(replace(coalesce(${column}, ''), char(13)||char(10), char(10)), char(13), char(10)), char(10), char(13)||char(10)) AS BLOB))`;
}

function listOctets(row) {
	const textSize = Number(row.textOctets) || 0;
	const htmlSize = Number(row.htmlOctets) || 0;
	const headAndMime = buildRfc822({
		...row,
		text: textSize ? 'x' : '',
		content: htmlSize ? 'x' : ''
	});
	return new TextEncoder().encode(headAndMime).length
		+ Math.max(0, textSize - 1) + Math.max(0, htmlSize - 1);
}

function buildRfc822(row) {
	const from = formatAddress(row.sendEmail || '', row.name || '');
	const to = formatAddressList(row.recipient) || formatAddress(row.toEmail || '', row.toName || '');
	const cc = formatAddressList(row.cc);
	const date = row.createTime ? new Date(row.createTime).toUTCString() : new Date().toUTCString();
	const messageId = escapeHeader(row.messageId) || `<cloudmail-${row.emailId}@${getDomain(row.toEmail || row.sendEmail || '')}>`;
	const subject = encodeHeader(row.subject || '');
	const text = row.text || '';
	const html = row.content || '';

	const headers = [];
	headers.push(`From: ${from || 'unknown@example.com'}`);
	if (to) headers.push(`To: ${to}`);
	if (cc) headers.push(`Cc: ${cc}`);
	headers.push(`Subject: ${subject}`);
	headers.push(`Date: ${date}`);
	headers.push(`Message-ID: ${messageId}`);
	if (row.inReplyTo) headers.push(`In-Reply-To: ${escapeHeader(row.inReplyTo)}`);
	if (row.relation) headers.push(`References: ${escapeHeader(row.relation)}`);
	headers.push('MIME-Version: 1.0');
	headers.push('X-Mailer: CloudMail POP3 Gateway');

	if (text && html) {
		const boundary = makeBoundary('ALT', row.emailId);
		headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
		return [
			...headers,
			'',
			`--${boundary}`,
			'Content-Type: text/plain; charset=UTF-8',
			'Content-Transfer-Encoding: 8bit',
			'',
			normalizeBody(text),
			`--${boundary}`,
			'Content-Type: text/html; charset=UTF-8',
			'Content-Transfer-Encoding: 8bit',
			'',
			normalizeBody(html),
			`--${boundary}--`,
			''
		].join('\r\n');
	}

	if (html) {
		headers.push('Content-Type: text/html; charset=UTF-8');
		headers.push('Content-Transfer-Encoding: 8bit');
		return [...headers, '', normalizeBody(html), ''].join('\r\n');
	}

	headers.push('Content-Type: text/plain; charset=UTF-8');
	headers.push('Content-Transfer-Encoding: 8bit');
	return [...headers, '', normalizeBody(text || ''), ''].join('\r\n');
}

async function assertAccount(c, accountId, userId) {
	const accountRow = await accountService.selectById(c, accountId);
	if (!accountRow || accountRow.userId !== userId) {
		throw new BizError('POP3 account not found', 404);
	}
	const userRow = await userService.selectById(c, userId);
	if (!userRow || userService.isExpired(c, userRow)) {
		throw new BizError('POP3 account expired', 401);
	}
	return accountRow;
}

const pop3Service = {
	async auth(c, params) {
		const emailAddress = String(params.email || '').trim();
		const popSecret = String(params.popSecret || '');
		const accountRow = await accountService.verifyPopSecret(c, emailAddress, popSecret);
		if (!accountRow) {
			throw new BizError('POP3 authentication failed', 401);
		}
		const userRow = await userService.selectById(c, accountRow.userId);
		if (!userRow || userService.isExpired(c, userRow)) {
			throw new BizError('POP3 account expired', 401);
		}
		return normalizeAccount(accountRow);
	},

	async list(c, params) {
		const accountId = toInt(params.accountId);
		const userId = toInt(params.userId);
		const limit = Math.max(1, Math.min(2000, Math.floor(toInt(params.limit, 500))));
		const before = params.beforeEmailId == null ? null : Number(params.beforeEmailId);
		if (before !== null && (!Number.isSafeInteger(before) || before < 1)) {
			throw new BizError('Invalid POP3 list cursor', 400);
		}

		await assertAccount(c, accountId, userId);

		// Keyset paging, newest IDs first. Pages are returned in ascending
		// order to retain the original response shape and UIDL format.
		const query = `SELECT email_id AS emailId, send_email AS sendEmail,
			name, subject, recipient, cc, to_email AS toEmail, to_name AS toName,
			in_reply_to AS inReplyTo, relation, message_id AS messageId,
			create_time AS createTime,
			${normalizedOctets('text')} AS textOctets,
			${normalizedOctets('content')} AS htmlOctets
			FROM email WHERE account_id = ? AND user_id = ? AND type = ? AND is_del = ?
			${before === null ? '' : 'AND email_id < ?'}
			ORDER BY email_id DESC LIMIT ?`;
		const args = [accountId, userId, emailConst.type.RECEIVE, isDel.NORMAL];
		if (before !== null) args.push(before);
		args.push(limit);
		const { results: rows } = await c.env.db.prepare(query).bind(...args).all();
		return rows.reverse().map(row => ({
			emailId: row.emailId,
			uid: `cloudmail-${row.emailId}`,
			octets: listOctets(row),
			createTime: row.createTime || null
		}));
	},

	async message(c, params) {
		const accountId = toInt(params.accountId);
		const userId = toInt(params.userId);
		const emailId = toInt(params.emailId);
		await assertAccount(c, accountId, userId);

		const row = await orm(c).select().from(email).where(and(
			eq(email.emailId, emailId),
			eq(email.accountId, accountId),
			eq(email.userId, userId),
			eq(email.type, emailConst.type.RECEIVE),
			eq(email.isDel, isDel.NORMAL)
		)).get();

		if (!row) {
			throw new BizError('POP3 message not found', 404);
		}

		const raw = buildRfc822(row);
		return {
			emailId,
			uid: `cloudmail-${emailId}`,
			octets: new TextEncoder().encode(raw).length,
			rfc822: raw
		};
	},

	async delete(c, params) {
		const accountId = toInt(params.accountId);
		const userId = toInt(params.userId);
		const ids = Array.isArray(params.emailIds)
			? [...new Set(params.emailIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
			: [];
		await assertAccount(c, accountId, userId);
		if (!ids.length) return { deleted: 0 };
		if (ids.length > 10000) throw new BizError('Too many POP3 delete IDs', 400);

		// The D1 bind limit applies to each statement. Keep the update
		// atomic, including for QUIT with many marked messages.
		const statements = [];
		for (let i = 0; i < ids.length; i += 90) {
			const part = ids.slice(i, i + 90);
			statements.push(c.env.db.prepare(
				`UPDATE email SET is_del = ? WHERE account_id = ? AND user_id = ?
				AND type = ? AND is_del = ? AND email_id IN (${part.map(() => '?').join(',')})`
			).bind(isDel.DELETE, accountId, userId, emailConst.type.RECEIVE, isDel.NORMAL, ...part));
		}
		const results = await c.env.db.batch(statements);
		return { deleted: results.reduce((sum, r) => sum + (r.meta?.changes || 0), 0) };
	}

};

export default pop3Service;
