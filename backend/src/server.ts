import bcrypt from 'bcryptjs';
import cors from 'cors';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import PDFDocument from 'pdfkit';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import { initDb, pool, query } from './db.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const invoiceDir = path.join(rootDir, 'storage', 'invoices');
fs.mkdirSync(invoiceDir, { recursive: true });

const app = express();
app.use(cors({ origin: process.env.CLIENT_URL || '*' }));
app.use(express.json());
app.use('/invoices', express.static(invoiceDir));

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const PAYMENT_MODE = process.env.PAYMENT_MODE || 'mock';
const API_BASE_URL = process.env.API_BASE_URL || `http://localhost:${PORT}`;

type DbUser = {
  id: string;
  full_name: string;
  phone_number: string;
  email: string;
  password_hash: string;
  accepted_terms_at: string;
  created_at: string;
};

type AuthUser = {
  id: string;
  fullName: string;
  phoneNumber: string;
  email: string;
  acceptedTermsAt: string;
  createdAt: string;
};

type MenuItem = {
  id: string;
  name: string;
  description: string;
  price: number;
  category: 'Appetizer' | 'Starter' | 'Main' | 'Dessert' | 'Drink';
};

type Restaurant = {
  id: string;
  name: string;
  subtitle: string;
  city: string;
  tableCode: string;
  categories: MenuItem['category'][];
  menu: MenuItem[];
};

type OrderItem = {
  itemId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
};

type Order = {
  id: string;
  userId: string;
  restaurantId: string;
  items: OrderItem[];
  subtotal: number;
  vat: number;
  total: number;
  paymentMethod: 'card' | 'mtn' | 'airtel' | 'cash';
  paymentStatus: 'paid' | 'pending';
  paymentProvider: string;
  paymentReference: string;
  invoiceFile: string;
  createdAt: string;
};

type Feedback = {
  id: string;
  orderId: string;
  userId: string;
  rating: number;
  comment?: string;
  createdAt: string;
};

type ReceiptEmailResult = {
  skipped: boolean;
  reason?: string;
  previewUrl?: string | false;
  messageId?: string;
  mode: 'smtp' | 'ethereal' | 'skipped';
};

type AuthedRequest = Request & { user: AuthUser };

const restaurants: Restaurant[] = [
  {
    id: 'choose-kigali',
    name: 'Choose Kigali',
    subtitle: 'World, African, Pizzeria, Coffee',
    city: 'Kigali',
    tableCode: 'N8',
    categories: ['Appetizer', 'Starter', 'Main', 'Dessert', 'Drink'],
    menu: [
      {
        id: 'drink-1',
        name: 'Tom Yummy',
        description: 'Kaffir lime vodka, lemongrass, ginger, citrus',
        price: 5000,
        category: 'Drink',
      },
      {
        id: 'drink-2',
        name: 'Singapore Sling',
        description: 'Gin, grenadine, citrus, cucumber',
        price: 5000,
        category: 'Drink',
      },
      {
        id: 'drink-3',
        name: 'White Russian',
        description: 'Vanilla, coffee and chocolate with orange hints',
        price: 6000,
        category: 'Drink',
      },
      {
        id: 'starter-1',
        name: 'Plantain Croquettes',
        description: 'Crunchy croquettes with herb aioli',
        price: 4500,
        category: 'Starter',
      },
      {
        id: 'main-1',
        name: 'Grilled Tilapia',
        description: 'Tilapia with cassava puree and salsa',
        price: 12000,
        category: 'Main',
      },
      {
        id: 'dessert-1',
        name: 'Passion Cheesecake',
        description: 'Creamy cheesecake with tropical glaze',
        price: 5500,
        category: 'Dessert',
      },
    ],
  },
];

let cachedTestTransporter: nodemailer.Transporter | null = null;
let lastReceiptEmail: {
  to: string;
  subject: string;
  previewUrl?: string | false;
  invoiceUrl: string;
  mode: ReceiptEmailResult['mode'];
} | null = null;

const mapUser = (row: DbUser): AuthUser => ({
  id: row.id,
  fullName: row.full_name,
  phoneNumber: row.phone_number,
  email: row.email,
  acceptedTermsAt: row.accepted_terms_at,
  createdAt: row.created_at,
});

const signToken = (user: AuthUser) =>
  jwt.sign({ sub: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

const getUserById = async (userId: string) => {
  const result = await query<DbUser>(
    `SELECT id, full_name, phone_number, email, password_hash, accepted_terms_at, created_at
     FROM users
     WHERE id = $1`,
    [userId],
  );
  return result.rows[0];
};

const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ message: 'Missing bearer token.' });
  }

  try {
    const token = header.slice(7);
    const payload = jwt.verify(token, JWT_SECRET) as { sub: string };
    const user = await getUserById(payload.sub);
    if (!user) {
      return res.status(401).json({ message: 'Invalid token user.' });
    }

    (req as AuthedRequest).user = mapUser(user);
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token.' });
  }
};

const registerSchema = z.object({
  fullName: z.string().trim().min(2),
  phoneNumber: z.string().trim().min(7),
  email: z.email(),
  password: z
    .string()
    .min(8)
    .regex(/[A-Z]/, 'Password must include an uppercase letter.')
    .regex(/[a-z]/, 'Password must include a lowercase letter.')
    .regex(/[0-9]/, 'Password must include a number.'),
  acceptedTerms: z.literal(true),
});

const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(8),
});

const checkoutSchema = z.object({
  restaurantId: z.string(),
  paymentMethod: z.enum(['card', 'mtn', 'airtel', 'cash']),
  items: z
    .array(
      z.object({
        itemId: z.string(),
        quantity: z.number().int().positive(),
      }),
    )
    .min(1),
});

const feedbackSchema = z.object({
  orderId: z.string().uuid(),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(500).optional(),
});

const getTransporter = async (): Promise<{
  transporter: nodemailer.Transporter | null;
  mode: ReceiptEmailResult['mode'];
}> => {
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return {
      transporter: nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: false,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      }),
      mode: 'smtp',
    };
  }

  if (cachedTestTransporter) {
    return { transporter: cachedTestTransporter, mode: 'ethereal' };
  }

  const testAccount = await nodemailer.createTestAccount();
  cachedTestTransporter = nodemailer.createTransport({
    host: testAccount.smtp.host,
    port: testAccount.smtp.port,
    secure: testAccount.smtp.secure,
    auth: {
      user: testAccount.user,
      pass: testAccount.pass,
    },
  });

  return { transporter: cachedTestTransporter, mode: 'ethereal' };
};

const createInvoice = async (order: Order, user: AuthUser, restaurant: Restaurant) => {
  const fileName = `${order.id}.pdf`;
  const filePath = path.join(invoiceDir, fileName);

  await new Promise<void>((resolve, reject) => {
    const pdf = new PDFDocument({ margin: 48 });
    const stream = fs.createWriteStream(filePath);

    pdf.pipe(stream);
    pdf.fontSize(24).text('SupaMenu Invoice');
    pdf.moveDown();
    pdf.fontSize(12).text(`Invoice ID: ${order.id}`);
    pdf.text(`Customer: ${user.fullName}`);
    pdf.text(`Email: ${user.email}`);
    pdf.text(`Phone: ${user.phoneNumber}`);
    pdf.text(`Restaurant: ${restaurant.name}`);
    pdf.text(`Date: ${new Date(order.createdAt).toLocaleString()}`);
    pdf.text(`Payment provider: ${order.paymentProvider}`);
    pdf.text(`Payment reference: ${order.paymentReference}`);
    pdf.moveDown();

    order.items.forEach((item) => {
      pdf.text(
        `${item.name} x ${item.quantity} @ ${item.unitPrice} = ${item.lineTotal} RWF`,
      );
    });

    pdf.moveDown();
    pdf.text(`Subtotal: ${order.subtotal} RWF`);
    pdf.text(`VAT (18%): ${order.vat} RWF`);
    pdf.fontSize(14).text(`Total: ${order.total} RWF`);
    pdf.text(`Payment status: ${order.paymentStatus}`);
    pdf.end();

    stream.on('finish', () => resolve());
    stream.on('error', reject);
  });

  return fileName;
};

const sendReceiptEmail = async (order: Order, user: AuthUser) => {
  const { transporter, mode } = await getTransporter();
  if (!transporter) {
    return { skipped: true, reason: 'SMTP not configured', mode: 'skipped' } satisfies ReceiptEmailResult;
  }

  const receiptUrl = `${API_BASE_URL}/invoices/${order.invoiceFile}`;
  const subject = `Your SupaMenu receipt for order ${order.id}`;
  const info = await transporter.sendMail({
    from: process.env.SMTP_FROM || 'SupaMenu <no-reply@supamenu.app>',
    to: user.email,
    subject,
    text: `Thank you for your order. Your invoice is available at ${receiptUrl}`,
    html: `<p>Thank you for your order.</p><p>Your invoice is available at <a href="${receiptUrl}">${receiptUrl}</a>.</p>`,
  });
  const previewUrl = nodemailer.getTestMessageUrl(info);

  lastReceiptEmail = {
    to: user.email,
    subject,
    previewUrl,
    invoiceUrl: receiptUrl,
    mode,
  };

  return {
    skipped: false,
    previewUrl,
    messageId: info.messageId,
    mode,
  } satisfies ReceiptEmailResult;
};

const processPayment = async (
  paymentMethod: Order['paymentMethod'],
  amount: number,
): Promise<{
  provider: string;
  paymentStatus: Order['paymentStatus'];
  reference: string;
  amount: number;
}> => {
  if (PAYMENT_MODE === 'mock') {
    return {
      provider: 'mock',
      paymentStatus: paymentMethod === 'cash' ? 'pending' : 'paid',
      reference: `pay_${uuid().slice(0, 8)}`,
      amount,
    };
  }

  return {
    provider: PAYMENT_MODE,
    paymentStatus: paymentMethod === 'cash' ? 'pending' : 'paid',
    reference: `ext_${uuid().slice(0, 8)}`,
    amount,
  };
};

const getRestaurant = (restaurantId: string) =>
  restaurants.find((entry) => entry.id === restaurantId);

const getOrderWithItems = async (orderId: string) => {
  const orderResult = await query<{
    id: string;
    user_id: string;
    restaurant_id: string;
    subtotal: number;
    vat: number;
    total: number;
    payment_method: Order['paymentMethod'];
    payment_status: Order['paymentStatus'];
    payment_provider: string;
    payment_reference: string;
    invoice_file: string | null;
    created_at: string;
  }>(
    `SELECT id, user_id, restaurant_id, subtotal, vat, total, payment_method, payment_status,
            payment_provider, payment_reference, invoice_file, created_at
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const order = orderResult.rows[0];
  if (!order) {
    return null;
  }

  const itemsResult = await query<{
    item_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>(
    `SELECT item_id, name, quantity, unit_price, line_total
     FROM order_items
     WHERE order_id = $1
     ORDER BY name`,
    [orderId],
  );

  return {
    id: order.id,
    userId: order.user_id,
    restaurantId: order.restaurant_id,
    subtotal: order.subtotal,
    vat: order.vat,
    total: order.total,
    paymentMethod: order.payment_method,
    paymentStatus: order.payment_status,
    paymentProvider: order.payment_provider,
    paymentReference: order.payment_reference,
    invoiceFile: order.invoice_file ?? '',
    createdAt: order.created_at,
    items: itemsResult.rows.map((item) => ({
      itemId: item.item_id,
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unit_price,
      lineTotal: item.line_total,
    })),
  } satisfies Order;
};

app.get('/health', async (_req, res, next) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true, paymentMode: PAYMENT_MODE, database: 'connected' });
  } catch (error) {
    next(error);
  }
});

app.get('/dev/last-receipt-email', (_req, res) => {
  if (!lastReceiptEmail) {
    return res.status(404).json({ message: 'No receipt email has been sent yet.' });
  }

  res.json(lastReceiptEmail);
});

app.post('/auth/register', async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.flatten() });
    }

    const existing = await query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
      parsed.data.email.toLowerCase(),
    ]);
    if (existing.rows[0]) {
      return res.status(409).json({ message: 'Email already registered.' });
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    const userId = uuid();
    const acceptedTermsAt = new Date().toISOString();

    await query(
      `INSERT INTO users (id, full_name, phone_number, email, password_hash, accepted_terms_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        userId,
        parsed.data.fullName,
        parsed.data.phoneNumber,
        parsed.data.email.toLowerCase(),
        passwordHash,
        acceptedTermsAt,
      ],
    );

    res.status(201).json({
      message: 'Registration successful. Please sign in to continue.',
      user: {
        id: userId,
        fullName: parsed.data.fullName,
        phoneNumber: parsed.data.phoneNumber,
        email: parsed.data.email.toLowerCase(),
        acceptedTermsAt,
      },
    });
  } catch (error) {
    next(error);
  }
});

app.post('/auth/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.flatten() });
    }

    const result = await query<DbUser>(
      `SELECT id, full_name, phone_number, email, password_hash, accepted_terms_at, created_at
       FROM users
       WHERE email = $1`,
      [parsed.data.email.toLowerCase()],
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const valid = await bcrypt.compare(parsed.data.password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ message: 'Invalid credentials.' });
    }

    const authUser = mapUser(user);
    res.json({
      token: signToken(authUser),
      user: authUser,
    });
  } catch (error) {
    next(error);
  }
});

app.get('/restaurants', (_req, res) => {
  res.json(
    restaurants.map((restaurant) => ({
      id: restaurant.id,
      name: restaurant.name,
      subtitle: restaurant.subtitle,
      city: restaurant.city,
      tableCode: restaurant.tableCode,
      categories: restaurant.categories,
    })),
  );
});

app.get('/restaurants/:restaurantId/menu', (req, res) => {
  const restaurantId = Array.isArray(req.params.restaurantId)
    ? req.params.restaurantId[0]
    : req.params.restaurantId;
  const restaurant = getRestaurant(restaurantId);
  if (!restaurant) {
    return res.status(404).json({ message: 'Restaurant not found.' });
  }

  res.json(restaurant);
});

app.post('/orders/checkout', requireAuth, async (req, res, next) => {
  const client = await pool.connect();

  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.flatten() });
    }

    const user = (req as AuthedRequest).user;
    const restaurant = getRestaurant(parsed.data.restaurantId);
    if (!restaurant) {
      return res.status(404).json({ message: 'Restaurant not found.' });
    }

    const orderItems: OrderItem[] = parsed.data.items.map(({ itemId, quantity }) => {
      const menuItem = restaurant.menu.find((entry) => entry.id === itemId);
      if (!menuItem) {
        throw new Error(`Unknown menu item ${itemId}`);
      }

      return {
        itemId,
        name: menuItem.name,
        quantity,
        unitPrice: menuItem.price,
        lineTotal: menuItem.price * quantity,
      };
    });

    const subtotal = orderItems.reduce((sum, item) => sum + item.lineTotal, 0);
    const vat = Math.round(subtotal * 0.18);
    const total = subtotal + vat;
    const paymentResult = await processPayment(parsed.data.paymentMethod, total);
    const orderId = uuid();
    const createdAt = new Date().toISOString();

    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (
         id, user_id, restaurant_id, subtotal, vat, total,
         payment_method, payment_status, payment_provider, payment_reference, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        orderId,
        user.id,
        restaurant.id,
        subtotal,
        vat,
        total,
        parsed.data.paymentMethod,
        paymentResult.paymentStatus,
        paymentResult.provider,
        paymentResult.reference,
        createdAt,
      ],
    );

    for (const item of orderItems) {
      await client.query(
        `INSERT INTO order_items (id, order_id, item_id, name, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          uuid(),
          orderId,
          item.itemId,
          item.name,
          item.quantity,
          item.unitPrice,
          item.lineTotal,
        ],
      );
    }

    await client.query('COMMIT');

    const order: Order = {
      id: orderId,
      userId: user.id,
      restaurantId: restaurant.id,
      items: orderItems,
      subtotal,
      vat,
      total,
      paymentMethod: parsed.data.paymentMethod,
      paymentStatus: paymentResult.paymentStatus,
      paymentProvider: paymentResult.provider,
      paymentReference: paymentResult.reference,
      invoiceFile: '',
      createdAt,
    };

    order.invoiceFile = await createInvoice(order, user, restaurant);
    await query('UPDATE orders SET invoice_file = $1 WHERE id = $2', [
      order.invoiceFile,
      order.id,
    ]);
    const emailResult = await sendReceiptEmail(order, user);

    res.status(201).json({
      order,
      payment: paymentResult,
      receiptEmail: emailResult,
      invoiceUrl: `/invoices/${order.invoiceFile}`,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});

app.get('/orders/:orderId', requireAuth, async (req, res, next) => {
  try {
    const user = (req as AuthedRequest).user;
    const orderId = Array.isArray(req.params.orderId)
      ? req.params.orderId[0]
      : req.params.orderId;
    const order = await getOrderWithItems(orderId);

    if (!order || order.userId !== user.id) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    res.json(order);
  } catch (error) {
    next(error);
  }
});

app.post('/feedback', requireAuth, async (req, res, next) => {
  try {
    const parsed = feedbackSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.flatten() });
    }

    const user = (req as AuthedRequest).user;
    const order = await getOrderWithItems(parsed.data.orderId);
    if (!order || order.userId !== user.id) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    const feedbackId = uuid();
    const createdAt = new Date().toISOString();
    await query(
      `INSERT INTO feedback (id, order_id, user_id, rating, comment, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        feedbackId,
        parsed.data.orderId,
        user.id,
        parsed.data.rating,
        parsed.data.comment ?? null,
        createdAt,
      ],
    );

    const entry: Feedback = {
      id: feedbackId,
      orderId: parsed.data.orderId,
      userId: user.id,
      rating: parsed.data.rating,
      comment: parsed.data.comment,
      createdAt,
    };

    res.status(201).json(entry);
  } catch (error) {
    next(error);
  }
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof Error) {
    return res.status(400).json({ message: error.message });
  }

  res.status(500).json({ message: 'Unexpected server error.' });
});

const start = async () => {
  await initDb();
  app.listen(PORT, () => {
    console.log(`SupaMenu backend running on http://localhost:${PORT}`);
  });
};

start().catch((error) => {
  console.error('Failed to start backend', error);
  process.exit(1);
});
