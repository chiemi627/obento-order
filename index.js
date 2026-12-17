const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const nodemailer = require('nodemailer');
const line = require('@line/bot-sdk');
const app = express();

const { date_jpn, dbget, get_datestr, nextorderday } = require('./utilities');
const { parseMenuWorkbook } = require('./utilities/menu-import');

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const lineConfig = {
  channelAccessToken: process.env['LINE_CHANNEL_ACCESS_TOKEN'] || '',
  channelSecret: process.env['LINE_CHANNEL_SECRET'] || '',
};
const lineClient = new line.messagingApi.MessagingApiClient({ channelAccessToken: lineConfig.channelAccessToken });

// LINE Webhook
app.post('/line/webhook', express.json(), async (req, res) => {
  res.status(200).end();
  try {
    const events = req.body.events || [];
    for (const event of events) {
      if (event.type === 'message' && event.source && event.source.userId) {
        const userId = event.source.userId;
        await lineClient.replyMessage({
          replyToken: event.replyToken,
          messages: [{ type: 'text', text: `あなたのUser IDは:\n${userId}\n\nこの値をシステム管理者にお伝えください。` }]
        });
      }
    }
  } catch (err) {
    console.error('LINE webhook error:', err);
  }
});

const bodyParser = require("body-parser");
app.set("view_engine", "ejs");
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static("public"));
module.exports = app;

const { Pool } = require('pg');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false,
  }
});

// LINE送信ログテーブルを起動時に作成
pool.query(`
  CREATE TABLE IF NOT EXISTS line_send_log (
    id SERIAL PRIMARY KEY,
    sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    message TEXT,
    status TEXT,
    error_message TEXT
  )
`).catch(err => console.error('line_send_log table error:', err));

const menuDraftTableReady = pool.query(`
  CREATE TABLE IF NOT EXISTS menu_draft (
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    source TEXT NOT NULL CHECK (source IN ('upload', 'api')),
    file_name TEXT NOT NULL,
    start_date TEXT,
    end_date TEXT,
    menu_csv TEXT NOT NULL DEFAULT '',
    raw_text TEXT NOT NULL DEFAULT '',
    content_kind TEXT NOT NULL DEFAULT '何もなし',
    images JSONB,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'registered', 'discarded'))
  )
`).then(() => pool.query(`
  ALTER TABLE menu_draft ADD COLUMN IF NOT EXISTS debug_info TEXT
`)).catch((err) => {
  console.error('menu_draft table error:', err.message);
});

const menuUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, callback) {
    if (path.extname(file.originalname).toLowerCase() !== '.xlsx') {
      return callback(new Error('拡張子 .xlsx のファイルを選択してください'));
    }
    callback(null, true);
  },
});

function uploadXlsx(req, res, next) {
  menuUpload.single('file')(req, res, (err) => {
    if (err) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      if (req.path === '/api/menu-import') {
        return res.status(status).json({ ok: false, error: err.message || 'invalid upload' });
      }
      return res.status(status).send(err.message || 'xlsxファイルをアップロードできませんでした');
    }
    if (!req.file) {
      if (req.path === '/api/menu-import') {
        return res.status(400).json({ ok: false, error: 'xlsx file is required' });
      }
      return res.status(400).send('xlsxファイルを選択してください');
    }
    next();
  });
}

function checkMenuImportToken(req, res, next) {
  const expectedToken = process.env.MENU_IMPORT_TOKEN;
  if (!expectedToken) return res.status(403).json({ ok: false, error: 'forbidden' });

  const expected = Buffer.from(expectedToken, 'utf8');
  const provided = Buffer.from(req.get('X-Import-Token') || '', 'utf8');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  next();
}

async function createMenuDraft(file, source, mailDate = '') {
  await menuDraftTableReady;
  const parsed = await parseMenuWorkbook(file.buffer, { referenceDate: new Date(), mailDate });
  const result = await pool.query(
    `INSERT INTO menu_draft
       (source, file_name, start_date, end_date, menu_csv, raw_text, content_kind, images, debug_info)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      source,
      file.originalname,
      parsed.startDate || null,
      parsed.endDate || null,
      parsed.menuCsv || '',
      parsed.rawText || '',
      parsed.contentKind || '何もなし',
      parsed.images.length ? JSON.stringify(parsed.images) : null,
      parsed.debugInfo || '',
    ]
  );
  return result.rows[0].id;
}

async function replaceCurrentMenu(client, startDate, endDate, menuCsv) {
  const query = 'INSERT INTO menu(name,description,weekdays,price,regular,start_day,end_day) VALUES($1,$2,$3,$4,$5,$6,$7)';
  for (const row of (menuCsv || '').split(/\r?\n/)) {
    const data = row.split(',');
    if (data[0]?.trim() && data[0].trim() !== 'お弁当名') {
      const price = Number(data[3]);
      await client.query(query, [
        data[0].trim(),
        (data[1] || '').trim(),
        (data[2] || '').trim(),
        Number.isFinite(price) ? price : 0,
        0,
        startDate,
        endDate,
      ]);
    }
  }
  await client.query('DELETE FROM current_week');
  await client.query('INSERT INTO current_week values($1,$2)', [startDate, endDate]);
}

async function sendLineMessage(messageText) {
  const client = await pool.connect();
  try {
    await lineClient.pushMessage({
      to: process.env['LINE_USER_ID'],
      messages: [{ type: 'text', text: messageText }]
    });
    await client.query(
      'INSERT INTO line_send_log (message, status) VALUES ($1, $2)',
      [messageText, '成功']
    );
  } catch (err) {
    await client.query(
      'INSERT INTO line_send_log (message, status, error_message) VALUES ($1, $2, $3)',
      [messageText, '失敗', err.message]
    ).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

const passport = require('passport');
const session = require('express-session');
const { error } = require('console');
const MicrosoftStrategy = require('passport-microsoft').Strategy;

app.use(session({
  secret: 'keyboard cat',
  resave: false,
  saveUninitialized: true
}));

app.use(passport.initialize());
app.use(passport.session());

app.use((req, res, next) => {
  const adminMembers = process.env['ADMIN_MEMBERS'] || '';
  const mail = req.user && (req.user._json.mail || req.user._json.userPrincipalName);
  res.locals.admin = mail ? adminMembers.includes(mail) : false;
  next();
});

passport.serializeUser((user, done) => {
  done(null, user);
});
passport.deserializeUser((obj, done) => {
  done(null, obj);
});

passport.use(new MicrosoftStrategy({
  clientID: process.env['MICROSOFT_CLIENT_ID'],
  clientSecret: process.env['MICROSOFT_CLIENT_SECRET'],
  callbackURL: process.env['SERVER_DOMAIN'] + "/auth/microsoft/callback",
  scope: ['user.read'],
  tenant: 'common',
},
  function(accessToken, refreshToken, profile, done) {
    process.nextTick(() => {
      return done(null, profile);
    });
  }
));

app.get('/auth/microsoft', passport.authenticate('microsoft', { prompt: 'select_account' }), (req, res) => { });

app.get('/auth/microsoft/callback',
  passport.authenticate('microsoft', { failureRedirect: '/login' }),
  (req, res) => { res.redirect("/"); }
);

app.get('/login', (req, res) => {
  res.render('login.ejs', { user: req.user });
})


app.get('/logout',
  (req, res) => {
    req.logout((err) => {
      if (err) { return next(err); }
      res.redirect('/');
    });
  });

function ensureAuthenticated(req, res, next) {
  if (req.isAuthenticated()) { return next(); }
  res.redirect('/login');
}

const query_menu = "select m.id, m.name, m.price, m.description, m.price, m.weekdays,m.start_day,m.end_day from menu m where m.regular = 1 union all select m.id, m.name, m.price, m.description, m.price, m.weekdays,m.start_day,m.end_day from menu m join current_week c on m.start_day = c.start_day and m.end_day = c.end_day where m.regular=0;";


app.get('/', async (req, res) => {
  const client = await pool.connect();
  try {
    const result = await client.query(query_menu);
    res.render("index.ejs", {
      user: req.user,
      results: result.rows
    });
  } catch (err) {
    console.log(err);
  } finally {
    client.release();
  }
});

app.get('/orderform', ensureAuthenticated, async (req, res) => {
  try {
    const current_week = await dbget(pool, "select * from current_week", []);
    let start_day = current_week.start_day;
    const next_day = nextorderday(date_jpn(new Date()));
    if (next_day > Date.parse(current_week.start_day)) {
      start_day = get_datestr(next_day);
    }

    const client = await pool.connect();
    try {
      const result = await client.query(query_menu);
      res.render("orderform.ejs", {
        user: req.user,
        start_day: start_day,
        end_day: current_week.end_day,
        results: result.rows
      });
    } finally {
      client.release();
    }
  } catch (err) {
    console.log(err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

app.post('/order', async function(req, res) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { name, address: email, menu: obento_id, order_date, number, option } = req.body;

    const result = await client.query(
      'insert into obento_order(user_name,obento_id,order_date,number,email,option) values($1,$2,$3,$4,$5,$6) RETURNING id', [name, obento_id, order_date, number, email, option]
    );
    const orderId = result.rows[0].id;
    const orderResult = await client.query(
      'select * from obento_order o join menu m on o.obento_id=m.id where o.id = $1', [orderId]
    );

    await client.query('COMMIT');

    const orderData = orderResult.rows[0];
    send_confirmation_mail(orderData);
    res.render("ordered.ejs", { user: req.user, result: orderData });

  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.log(err);
    res.status(500).send('サーバーエラーが発生しました');
  } finally {
    client.release();
  }
});

app.post('/cancel-order', ensureAuthenticated, async (req, res) => {
  const client = await pool.connect();
  try {
    const { orderId } = req.body;
    const email = req.user?._json?.mail || req.user?._json?.userPrincipalName;

    if (!orderId || !email) {
      return res.status(400).json({ error: '注文情報を確認できません' });
    }

    // Only the account that placed the order may cancel it, before 18:30 JST
    // on the previous day. Keep the deadline check in the UPDATE to avoid races.
    const result = await client.query(
      `UPDATE obento_order AS o
       SET number = 0
       WHERE o.id = $1
         AND o.email = $2
         AND o.number > 0
         AND (o.order_date::date - 1 + TIME '18:30') > (NOW() AT TIME ZONE 'Asia/Tokyo')
       RETURNING o.id`,
      [orderId, email]
    );

    if (!result.rows.length) {
      return res.status(400).json({ error: '注文が見つからないか、キャンセル期限を過ぎています' });
    }

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'サーバーエラーが発生しました' });
  } finally {
    client.release();
  }
});

app.get('/orderlist', ensureAuthenticated, async (req, res) => {
  try {
    const email = req.user?._json?.mail || req.user?._json?.userPrincipalName;
    if (!email) return res.status(400).send('アカウントのメールアドレスを確認できません');
    const today = get_datestr(date_jpn(new Date()));
    const query = `
      SELECT o.order_date, m.name, o.number, o.option, o.id AS orderid,
             (o.order_date::date - 1 + TIME '18:30') > (NOW() AT TIME ZONE 'Asia/Tokyo') AS can_cancel
      FROM obento_order o
      JOIN menu m ON o.obento_id = m.id
      WHERE o.email = $1 AND o.order_date >= $2 AND o.number > 0
      ORDER BY o.order_date`;

    const client = await pool.connect();
    try {
      const result = await client.query(query, [email, today]);
      res.render("orderlist.ejs", { user: req.user, today: today, results: result.rows });
    } finally {
      client.release();
    }
  }
  catch (err) {
    console.log(err);
    res.status(500).send('サーバーエラーが発生しました');
  }
});

app.get('/admin/updatemenu', ensureAuthenticated, (req, res) => {
  if (res.locals.admin) {
    res.render("updatemenu.ejs", { user: req.user });
  } else {
    res.redirect(req.baseUrl + '/');
  }
});

app.get('/admin/menudrafts', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  try {
    await menuDraftTableReady;
    const result = await pool.query(
      'SELECT id, created_at, source, file_name, start_date, end_date, status FROM menu_draft ORDER BY created_at DESC, id DESC'
    );
    res.render('menudrafts.ejs', { user: req.user, drafts: result.rows, query: req.query });
  } catch (err) {
    console.error('Could not list menu drafts:', err.message);
    res.status(500).send('下書き一覧を読み込めませんでした');
  }
});

app.post('/admin/menudraft/upload', ensureAuthenticated, (req, res, next) => {
  if (!res.locals.admin) return res.redirect('/');
  next();
}, uploadXlsx, async (req, res) => {
  try {
    const id = await createMenuDraft(req.file, 'upload');
    res.redirect(`/admin/menudraft/${id}`);
  } catch (err) {
    console.error('Could not create uploaded menu draft:', err.message);
    res.status(400).send('メニューファイルを解析できませんでした。xlsx形式を確認してください。');
  }
});

app.get('/admin/menudraft/:id', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  try {
    await menuDraftTableReady;
    const result = await pool.query('SELECT * FROM menu_draft WHERE id = $1', [req.params.id]);
    if (!result.rows.length) return res.status(404).send('下書きが見つかりません');
    const draft = result.rows[0];
    try {
      draft.debugInfoParsed = JSON.parse(draft.debug_info || '{}');
    } catch {
      draft.debugInfoParsed = {};
    }
    res.render('menudraft.ejs', { user: req.user, draft });
  } catch (err) {
    console.error('Could not load menu draft:', err.message);
    res.status(500).send('下書きを読み込めませんでした');
  }
});

app.post('/admin/menudraft/:id/save', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  try {
    await menuDraftTableReady;
    const result = await pool.query(
      `UPDATE menu_draft SET start_date = $1, end_date = $2, menu_csv = $3
       WHERE id = $4 AND status = 'draft' RETURNING id`,
      [req.body.start_date || null, req.body.end_date || null, req.body.menu_csv || '', req.params.id]
    );
    if (!result.rows.length) return res.status(409).send('この下書きは編集できません');
    res.redirect(`/admin/menudraft/${req.params.id}`);
  } catch (err) {
    console.error('Could not save menu draft:', err.message);
    res.status(500).send('下書きを保存できませんでした');
  }
});

app.post('/admin/menudraft/:id/register', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  const client = await pool.connect();
  try {
    await menuDraftTableReady;
    await client.query('BEGIN');
    const selected = await client.query(
      `SELECT * FROM menu_draft WHERE id = $1 AND status = 'draft' FOR UPDATE`,
      [req.params.id]
    );
    if (!selected.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).send('この下書きは登録できません');
    }
    const draft = selected.rows[0];
    const startDate = req.body.start_date || draft.start_date;
    const endDate = req.body.end_date || draft.end_date;
    const menuCsv = req.body.menu_csv == null ? draft.menu_csv : req.body.menu_csv;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || '') || !/^\d{4}-\d{2}-\d{2}$/.test(endDate || '')) {
      await client.query('ROLLBACK');
      return res.status(400).send('開始日と終了日をYYYY-MM-DD形式で入力してください');
    }

    await replaceCurrentMenu(client, startDate, endDate, menuCsv);
    await client.query(
      `UPDATE menu_draft SET start_date = $1, end_date = $2, menu_csv = $3, status = 'registered'
       WHERE id = $4`,
      [startDate, endDate, menuCsv, req.params.id]
    );
    await client.query('COMMIT');
    res.redirect('/admin/menudrafts?registered=1');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Could not register menu draft:', err.message);
    res.status(500).send('メニューを登録できませんでした');
  } finally {
    client.release();
  }
});

app.post('/admin/menudraft/:id/discard', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  try {
    await menuDraftTableReady;
    const result = await pool.query(
      `UPDATE menu_draft SET status = 'discarded' WHERE id = $1 AND status = 'draft' RETURNING id`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(409).send('この下書きは破棄できません');
    res.redirect('/admin/menudrafts?discarded=1');
  } catch (err) {
    console.error('Could not discard menu draft:', err.message);
    res.status(500).send('下書きを破棄できませんでした');
  }
});

app.post('/api/menu-import', checkMenuImportToken, uploadXlsx, async (req, res) => {
  try {
    const mailDate = req.body.mail_date || '';
    if (mailDate && !isValidIsoDate(mailDate)) {
      return res.status(400).json({ ok: false, error: 'mail_date must be YYYY-MM-DD' });
    }
    const id = await createMenuDraft(req.file, 'api', mailDate);
    res.json({ ok: true, id });
  } catch (err) {
    console.error('Could not create API menu draft:', err.message);
    res.status(400).json({ ok: false, error: 'xlsx could not be parsed' });
  }
});

// app.post('/admin/downloaddb', (req, res) => {
//   if (req.body.token == process.env['ADMIN_TOKEN']) {
//     res.set('Content-disposition',
//       'attachment; filename=obento.db');
//     const data = fs.readFileSync("obento.db");
//     res.send(data);
//   } else {
//     res.redirect(req.baseUrl + '/');
//   }
// });

app.get('/admin/showorders', ensureAuthenticated, async (req, res) => {
  if (res.locals.admin) {
    try {
      const today = get_datestr(date_jpn(new Date()));
      const query = "select o.id as order_id,o.order_date,o.user_name,m.name,o.number from obento_order o join menu m on o.obento_id = m.id where o.order_date >= $1 and o.number > 0 order by order_date";

      const client = await pool.connect();
      try {
        const result = await client.query(query, [today]);
        res.render("orderlist_all.ejs", { today: today, results: result.rows });
      } finally {
        client.release();
      }
    }
    catch (err) {
      console.log(err);
      res.status(500).send('サーバーエラーが発生しました');
    }
  } else {
    res.redirect(req.baseUrl + '/');
  }
});


app.post('/admin/update', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.redirect('/');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await replaceCurrentMenu(client, req.body.start_date, req.body.end_date, req.body.menu);
    await client.query('COMMIT');
    res.redirect(req.baseUrl + '/');

  }
  catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.log(err);
    res.status(500).send('メニュー更新中にエラーが発生しました');
  }
  finally {
    client.release();
  }
});

app.post('/admin/testline', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.status(403).send('権限がありません');
  try {
    let date = date_jpn(new Date());
    date.setDate(date.getDate() + 1);
    const orderDate = get_datestr(date);
    const client = await pool.connect();
    try {
      const result = await client.query(
        `SELECT m.name, SUM(o.number) as number, STRING_AGG(o.user_name || '(' || o.number || o.option || ')', ', ') as details
         FROM obento_order o JOIN menu m ON o.obento_id = m.id
         WHERE o.order_date = $1 AND o.number > 0
         GROUP BY o.obento_id, m.name`,
        [orderDate]
      );
      const rows = result.rows || [];
      const messageLines = [`${orderDate}の注文は以下の通りです。`];
      for (let row of rows) {
        messageLines.push(`${row.name} ${row.number}個（${row.details}）`);
      }
      const messageText = messageLines.join('\n');
      await sendLineMessage(messageText);
      res.send('送信しました：<br/>' + messageLines.join('<br/>'));
    } finally {
      client.release();
    }
  } catch (err) {
    console.log(err);
    res.status(500).send('LINE送信中にエラーが発生しました：' + err.message);
  }
});

app.get('/admin/linelog', ensureAuthenticated, async (req, res) => {
  if (!res.locals.admin) return res.status(403).send('権限がありません');
  const client = await pool.connect();
  try {
    const result = await client.query(
      'SELECT sent_at, status, error_message, message FROM line_send_log ORDER BY sent_at DESC LIMIT 30'
    );
    res.render('linelog.ejs', { user: req.user, logs: result.rows });
  } finally {
    client.release();
  }
});

app.post('/sendorders', async (req, res) => {
  if (req.body.token == process.env['ADMIN_TOKEN']) {
    try {
      let date = date_jpn(new Date());
      date.setDate(date.getDate() + 1);
      const orderDate = get_datestr(date);

      const query = `
        SELECT 
          m.name,
          SUM(o.number) as number,
          STRING_AGG(o.user_name || '(' || o.number || o.option || ')', ', ') as details 
        FROM obento_order o 
        JOIN menu m ON o.obento_id = m.id 
        WHERE o.order_date = $1 AND o.number > 0 
        GROUP BY o.obento_id, m.name`;

      const client = await pool.connect();
      try {
        const result = await client.query(query, [orderDate]);
        const rows = result.rows || [];

        const messageLines = [`${orderDate}の注文は以下の通りです。`];
        for (let row of rows) {
          messageLines.push(`${row.name} ${row.number}個（${row.details}）`);
        }
        const messageText = messageLines.join('\n');

        await sendLineMessage(messageText);

        res.send(messageLines.join('<br/>'));
      } finally {
        client.release();
      }
    }
    catch (err) {
      console.log(err);
      res.status(500).send('LINE送信中にエラーが発生しました');
    }
  }
});


app.listen(3000, () => {
  console.log('server started');
});


function send_confirmation_mail(row) {
  const message = {
    to: row.email,
    from: {
      name: 'お弁当注文',
      address: process.env.GMAIL_USER,
    },
    subject: `お弁当注文（${row.order_date}）`,
    text: `
お弁当のご予約内容は以下の通りです。
12:10-12:30の間に食堂に行き、お弁当を受け取ってください。
お支払いはPaypayでお支払いください。支払いURLはTeamsにてお知らせしています。
不明な場合は渡辺のTeamsチャット（chiemi@a.tsukuba-tech.ac.jp）でご連絡ください。
===================================
購入日：${row.order_date}
メニュー：${row.name}　${row.price}円
個数：${row.number}個
備考：${row.option}
===================================

注文内容の修正および取り消しはできません。
ご理解の程よろしくお願いいたします。
`
  }
  Promise.resolve()
    .then(() => transporter.sendMail(message))
    .then(() => { console.log("Email sent"); })
    .catch(err => {
      console.error(`Failed to send confirmation email for order ${row.id} on ${row.order_date}: ${err.message}`);
    });
}
