/**
 * Hop-Map Full-Stack Backend Server
 * Express + Vite + Stripe & Payment API Integrations + SSG / Dynamic SEO Metadata Engine
 */

import express, { Request, Response } from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import Stripe from 'stripe';
import nodemailer from 'nodemailer';
import { BARS_DATA } from './src/data';
import { parseRoute, getCitySlug, getSpotSlug } from './src/lib/router';
import { getSpotMeta, getCityMeta, getHomeMeta, injectMetaTags, PageMeta } from './src/lib/seo';

const OFFICIAL_REPORT_EMAIL = 'cobeertaste@gmail.com';

const uniqueZones = Array.from(new Set(BARS_DATA.map((b) => b.zone))).filter(Boolean) as string[];

function getMetaForRequest(req: Request): PageMeta {
  const url = req.originalUrl || req.url || req.path;
  const parsed = parseRoute(url, BARS_DATA, uniqueZones);
  
  // Also check query param or header
  let lang: 'PT' | 'EN' = parsed.lang || 'PT';
  const queryLang = (req.query.lang as string)?.toUpperCase();
  if (queryLang === 'EN' || queryLang === 'PT') {
    lang = queryLang;
  }

  if (parsed.bar) {
    return getSpotMeta(parsed.bar, lang);
  }
  if (parsed.zone) {
    return getCityMeta(parsed.zone, lang);
  }
  return getHomeMeta(lang);
}

// Lazy initialize Stripe instance with secret key validation (strictly server-side)
let stripeClient: Stripe | null = null;

function getStripe(): Stripe | null {
  const envKey = process.env.STRIPE_SECRET_KEY ? process.env.STRIPE_SECRET_KEY.trim() : '';
  let secretKey = '';

  // Ensure only valid secret/merchant keys (sk_..., rk_..., mk_...) are used on the backend and reject accidental client publishable keys (pk_...)
  if (envKey && !envKey.startsWith('pk_')) {
    secretKey = envKey;
  }

  if (!secretKey) {
    console.warn('[Stripe] No STRIPE_SECRET_KEY environment variable configured.');
    return null;
  }

  if (!stripeClient) {
    stripeClient = new Stripe(secretKey, {
      apiVersion: '2025-02-24.acacia' as any,
    });
  }
  return stripeClient;
}

// In-memory donation buffer for fast sync
interface ServerDonation {
  id: string;
  donorName: string;
  donorEmail?: string;
  userId?: string;
  amount: number;
  currency: string;
  paymentMethod: string;
  timestamp: string;
  month: string;
  status: string;
}
const serverDonationsCache: ServerDonation[] = [];
const serverMonthlyReportsCache: Record<string, any> = {};

function getEmailDispatchConfig(): {
  configured: boolean;
  provider: 'resend' | 'smtp' | 'none';
  from: string;
} {
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();
  const customFrom = (process.env.EMAIL_FROM || '').trim();

  if (resendKey) {
    return {
      configured: true,
      provider: 'resend',
      from: customFrom || 'Hop-Map <onboarding@resend.dev>',
    };
  }

  if (smtpUser && smtpPass) {
    return {
      configured: true,
      provider: 'smtp',
      from: customFrom || `Hop-Map <${smtpUser}>`,
    };
  }

  return {
    configured: false,
    provider: 'none',
    from: '',
  };
}

async function sendReportEmailViaProvider(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<{
  delivered: boolean;
  emailConfigured: boolean;
  provider: 'resend' | 'smtp' | 'none';
  messageId?: string;
  error?: string;
}> {
  const cfg = getEmailDispatchConfig();
  if (!cfg.configured) {
    return {
      delivered: false,
      emailConfigured: false,
      provider: 'none',
      error: 'Nenhum fornecedor de e-mail configurado no servidor (define RESEND_API_KEY ou SMTP_USER/SMTP_PASS).',
    };
  }

  if (cfg.provider === 'resend') {
    const resendKey = (process.env.RESEND_API_KEY || '').trim();
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: cfg.from,
          to: [params.to],
          subject: params.subject,
          text: params.text,
          html: params.html,
        }),
      });
      const data: any = await response.json().catch(() => ({}));
      if (!response.ok) {
        return {
          delivered: false,
          emailConfigured: true,
          provider: 'resend',
          error: data?.message || data?.error || `Resend HTTP ${response.status}`,
        };
      }
      return {
        delivered: true,
        emailConfigured: true,
        provider: 'resend',
        messageId: data?.id ? String(data.id) : undefined,
      };
    } catch (err: any) {
      return {
        delivered: false,
        emailConfigured: true,
        provider: 'resend',
        error: err?.message || 'Erro de rede ao contactar Resend API.',
      };
    }
  }

  try {
    const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
    const port = parseInt((process.env.SMTP_PORT || '465').trim(), 10) || 465;
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE.trim().toLowerCase() === 'true' : port === 465;
    const smtpUser = (process.env.SMTP_USER || '').trim().replace(/^["']|["']$/g, '');
    const smtpPass = (process.env.SMTP_PASS || '').replace(/\s+/g, '').replace(/^["']|["']$/g, '');
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
    });
    const info = await transporter.sendMail({
      from: cfg.from,
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html,
    });
    return {
      delivered: true,
      emailConfigured: true,
      provider: 'smtp',
      messageId: info?.messageId,
    };
  } catch (err: any) {
    return {
      delivered: false,
      emailConfigured: true,
      provider: 'smtp',
      error: err?.message || 'Erro ao enviar e-mail via SMTP.',
    };
  }
}

function checkMonthlyReportAutoDispatchScheduler() {
  const now = new Date();
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMonthKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  
  // Rule: Metrics begin strictly in August 2026 (2026-08)
  if (prevMonthKey < '2026-08') return;

  const isFirstDay = now.getDate() === 1;
  const dispatchKey = `auto_dispatch_${prevMonthKey}`;
  const emailCfg = getEmailDispatchConfig();
  
  if (isFirstDay && !serverMonthlyReportsCache[dispatchKey]) {
    if (emailCfg.configured) {
      console.log(`[Hop-Map Server Scheduler] 📅 Dia 1 do mês: pronto para envio automático de ${prevMonthKey} para ${OFFICIAL_REPORT_EMAIL} via ${emailCfg.provider}.`);
    } else {
      console.warn(`[Hop-Map Server Scheduler] ⚠️ Dia 1 do mês (${prevMonthKey}): envio automático de e-mail pendente — falta configurar RESEND_API_KEY ou SMTP_USER/SMTP_PASS no servidor.`);
    }
    serverMonthlyReportsCache[dispatchKey] = {
      month: prevMonthKey,
      targetEmail: OFFICIAL_REPORT_EMAIL,
      scheduledDate: `01/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`,
      status: emailCfg.configured ? 'scheduled_or_ready' : 'awaiting_email_config',
      emailDispatched: false,
      emailProvider: emailCfg.provider,
      timestamp: now.toISOString()
    };
  }
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const PORT = 3000;

  app.use(express.json());

  // Healthcheck endpoint
  app.get('/api/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'Hop-Map Backend', timestamp: new Date().toISOString() });
  });

  // Explicit Service Worker endpoint with appropriate PWA headers
  app.get(['/service-worker.js', '/sw.js'], (req: Request, res: Response) => {
    const swPath = path.resolve(process.cwd(), 'public', 'service-worker.js');
    if (fs.existsSync(swPath)) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.sendFile(swPath);
    }
    const distSwPath = path.resolve(process.cwd(), 'dist', 'service-worker.js');
    if (fs.existsSync(distSwPath)) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.sendFile(distSwPath);
    }
    res.status(404).send('Service Worker not found');
  });

  // Explicit Web App Manifest endpoints
  app.get(['/site.webmanifest', '/manifest.json'], (req: Request, res: Response) => {
    const manifestPath = path.resolve(process.cwd(), 'public', 'site.webmanifest');
    if (fs.existsSync(manifestPath)) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.sendFile(manifestPath);
    }
    const jsonPath = path.resolve(process.cwd(), 'public', 'manifest.json');
    if (fs.existsSync(jsonPath)) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.sendFile(jsonPath);
    }
    res.status(404).send('Manifest not found');
  });

  /**
   * Endpoint: Create Stripe Checkout Session (Card & PayPal)
   */
  app.post('/api/create-stripe-session', async (req: Request, res: Response) => {
    try {
      const { amount, donorName, donorEmail, origin } = req.body;
      const parsedAmount = Math.max(1, Math.round(Number(amount) * 100)); // in cents

      const stripe = getStripe();
      if (!stripe) {
        return res.status(500).json({ error: 'Stripe is not configured on server' });
      }

      const appOrigin = origin || req.headers.origin || 'https://www.cobeertaste.com';
      const cleanDonor = donorName ? String(donorName).trim() : 'Apoiante Hop-Map';

      let session;
      const sessionParams = {
        line_items: [
          {
            price_data: {
              currency: 'eur',
              product_data: {
                name: 'Oferece uma rodada à equipa 🍻 (Hop-Map)',
                description: `Apoio para manter os servidores e a plataforma Hop-Map 100% gratuita • Doador: ${cleanDonor}`,
                images: ['https://raw.githubusercontent.com/cobeertaste/hopmap/main/public/icon-512.png'],
              },
              unit_amount: parsedAmount,
            },
            quantity: 1,
          },
        ],
        mode: 'payment' as const,
        customer_email: donorEmail ? String(donorEmail) : undefined,
        metadata: {
          donorName: cleanDonor,
          amountEur: String(Number(amount).toFixed(2)),
          app: 'Hop-Map PWA',
          targetEmail: 'cobeertaste@gmail.com',
        },
        success_url: `${appOrigin}?donation_success=true&donor=${encodeURIComponent(cleanDonor)}&amount=${(parsedAmount / 100).toFixed(2)}`,
        cancel_url: `${appOrigin}?donation_cancel=true`,
      };

      try {
        // Try creating session with automatic payment methods (supports Card, PayPal, Apple Pay, Google Pay if enabled in Stripe Dashboard)
        session = await stripe.checkout.sessions.create(sessionParams);
      } catch (stripeErr: any) {
        console.warn('[Stripe] Dynamic checkout fallback to explicit card method:', stripeErr?.message);
        // Fallback to standard card payment method
        session = await stripe.checkout.sessions.create({
          ...sessionParams,
          payment_method_types: ['card'],
        });
      }

      return res.json({
        sessionId: session.id,
        url: session.url,
      });
    } catch (error: any) {
      console.error('[API create-stripe-session error]:', error);
      return res.status(500).json({
        error: error.message || 'Erro ao criar sessão de pagamento Stripe',
      });
    }
  });

  /**
   * Endpoint: Process MB WAY Payment Request & Reference
   */
  app.post('/api/process-mbway', async (req: Request, res: Response) => {
    try {
      const { phoneNumber, amount, donorName } = req.body;
      if (!phoneNumber) {
        return res.status(400).json({ error: 'Número de telemóvel é obrigatório' });
      }

      const cleanPhone = String(phoneNumber).replace(/\s+/g, '');
      const validPtPhone = /^(\+351)?9\d{8}$/.test(cleanPhone);

      if (!validPtPhone) {
        return res.status(400).json({ error: 'Por favor introduz um número de telemóvel português válido (ex: 912345678)' });
      }

      const referenceId = `MBW-${Date.now().toString().slice(-6)}`;
      const targetPhone = '+351 916259719';

      return res.json({
        status: 'pending_authorization',
        message: 'Aprova o pagamento na tua app MB WAY!',
        referenceId,
        donorPhone: cleanPhone,
        targetPhone,
        amount: Number(amount) || 2,
        instructions: `Envia ${Number(amount).toFixed(2)} € para o MB WAY ${targetPhone} com a referência ${referenceId} ou aprova o pedido no teu telemóvel.`,
      });
    } catch (error: any) {
      console.error('[API process-mbway error]:', error);
      return res.status(500).json({ error: 'Erro ao processar pedido MB WAY' });
    }
  });

  /**
   * Endpoint: Record Donation Event
   */
  app.post('/api/record-donation', (req: Request, res: Response) => {
    try {
      const donation = req.body;
      if (donation && donation.amount) {
        serverDonationsCache.unshift(donation);
        if (serverDonationsCache.length > 1000) serverDonationsCache.length = 1000;
      }
      return res.json({ success: true, count: serverDonationsCache.length });
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  /**
   * Endpoint: List Donations (Server Backup)
   */
  app.get('/api/donations', (req: Request, res: Response) => {
    const month = req.query.month as string;
    if (month) {
      return res.json(serverDonationsCache.filter((d) => d.month === month));
    }
    return res.json(serverDonationsCache);
  });

  /**
   * Endpoint: Send Monthly Report Email to cobeertaste@gmail.com (strictly locked recipient)
   */
  app.post('/api/send-monthly-report', async (req: Request, res: Response) => {
    try {
      const { report, htmlBody, textBody, forceResend } = req.body || {};
      if (!report || !report.month || typeof report.month !== 'string') {
        return res.status(400).json({ delivered: false, error: 'Dados do relatório inválidos.' });
      }

      const monthKey = String(report.month).trim();
      if (!/^\d{4}-\d{2}$/.test(monthKey)) {
        return res.status(400).json({ delivered: false, error: 'Formato de mês inválido.' });
      }

      // Prevent duplicate automatic dispatches when already genuinely delivered
      const cached = serverMonthlyReportsCache[monthKey];
      if (!forceResend && cached?.emailDispatched === true) {
        return res.json({
          delivered: true,
          alreadyDispatched: true,
          emailConfigured: getEmailDispatchConfig().configured,
          provider: cached.deliveryProvider || getEmailDispatchConfig().provider,
          messageId: cached.deliveryMessageId,
          sentAt: cached.sentAt,
          recipientEmail: OFFICIAL_REPORT_EMAIL,
        });
      }

      const monthLabel = String(report.monthLabel || monthKey).trim();
      const subject = `[Hop-Map] Relatório Mensal - ${monthLabel} (${monthKey})`;
      const safeText = typeof textBody === 'string' && textBody.trim().length > 0
        ? textBody
        : `Relatório Mensal Hop-Map (${monthLabel}) - Total Check-ins: ${report.totalCheckins ?? 0}`;
      const safeHtml = typeof htmlBody === 'string' && htmlBody.trim().length > 0
        ? htmlBody
        : `<pre>${safeText.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] || c))}</pre>`;

      const sendResult = await sendReportEmailViaProvider({
        to: OFFICIAL_REPORT_EMAIL,
        subject,
        text: safeText,
        html: safeHtml,
      });

      const nowIso = new Date().toISOString();
      serverMonthlyReportsCache[monthKey] = {
        ...report,
        recipientEmail: OFFICIAL_REPORT_EMAIL,
        status: sendResult.delivered ? 'sent' : 'generated',
        emailDispatched: sendResult.delivered,
        deliveryProvider: sendResult.provider,
        deliveryMessageId: sendResult.messageId,
        deliveryError: sendResult.error,
        sentAt: sendResult.delivered ? nowIso : cached?.sentAt,
        lastAttemptAt: nowIso,
        serverReceivedAt: nowIso,
      };

      if (sendResult.delivered) {
        console.log(`[Server] ✅ Relatório mensal ${monthKey} enviado para ${OFFICIAL_REPORT_EMAIL} via ${sendResult.provider}.`);
        return res.json({
          ...sendResult,
          sentAt: nowIso,
          recipientEmail: OFFICIAL_REPORT_EMAIL,
        });
      }

      console.warn(`[Server] ⚠️ Envio do relatório ${monthKey} falhou ou pendente de configuração: ${sendResult.error}`);
      return res.status(sendResult.emailConfigured ? 502 : 503).json({
        ...sendResult,
        lastAttemptAt: nowIso,
        recipientEmail: OFFICIAL_REPORT_EMAIL,
      });
    } catch (err: any) {
      console.error('[API send-monthly-report error]:', err);
      return res.status(500).json({
        delivered: false,
        emailConfigured: getEmailDispatchConfig().configured,
        error: err?.message || 'Erro interno ao enviar relatório mensal.',
      });
    }
  });

  /**
   * Endpoint: Record Monthly Report (Server Backup & Audit)
   */
  app.post('/api/record-monthly-report', (req: Request, res: Response) => {
    try {
      const report = req.body;
      if (report && report.month) {
        serverMonthlyReportsCache[report.month] = {
          ...(serverMonthlyReportsCache[report.month] || {}),
          ...report,
          serverReceivedAt: new Date().toISOString()
        };
        console.log(`[Server] Relatório mensal ${report.month} arquivado para ${report.recipientEmail || OFFICIAL_REPORT_EMAIL}.`);
      }
      return res.json({ success: true, month: report?.month });
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  /**
   * Endpoint: Get Monthly Reports & Email Delivery Status
   */
  app.get('/api/monthly-reports', (req: Request, res: Response) => {
    const emailCfg = getEmailDispatchConfig();
    const dispatchedMonths = Object.entries(serverMonthlyReportsCache)
      .filter(([key, val]) => /^\d{4}-\d{2}$/.test(key) && val?.emailDispatched === true)
      .map(([key]) => key);

    return res.json({
      metricsStartMonth: '2026-08',
      officialRecipient: OFFICIAL_REPORT_EMAIL,
      autoDispatchRule: 'Dia 1 de cada mês (métricas completas do mês anterior)',
      emailConfigured: emailCfg.configured,
      emailProvider: emailCfg.provider,
      dispatchedMonths,
      reports: serverMonthlyReportsCache
    });
  });

  /**
   * Endpoint: Verify email transport authentication without sending an email
   */
  app.get('/api/monthly-reports/verify', async (_req: Request, res: Response) => {
    const emailCfg = getEmailDispatchConfig();
    if (!emailCfg.configured) {
      return res.json({
        configured: false,
        verified: false,
        provider: 'none',
        error: 'Credenciais de e-mail não configuradas no servidor.'
      });
    }

    if (emailCfg.provider === 'resend') {
      return res.json({
        configured: true,
        verified: true,
        provider: 'resend'
      });
    }

    const rawUser = process.env.SMTP_USER || '';
    const rawPass = process.env.SMTP_PASS || '';
    const smtpUser = rawUser.trim().replace(/^["']|["']$/g, '');
    const smtpPass = rawPass.replace(/\s+/g, '').replace(/^["']|["']$/g, '');
    const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
    const port = parseInt((process.env.SMTP_PORT || '465').trim(), 10) || 465;
    const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE.trim().toLowerCase() === 'true' : port === 465;

    try {
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      });
      await transporter.verify();
      return res.json({
        configured: true,
        verified: true,
        provider: 'smtp',
        host,
        port,
        secure
      });
    } catch (err: any) {
      return res.status(502).json({
        configured: true,
        verified: false,
        provider: 'smtp',
        diagnostics: {
          host,
          port,
          secure,
          userIsEmail: smtpUser.includes('@'),
          userDomain: smtpUser.includes('@') ? smtpUser.split('@')[1] : '',
          passLengthNoSpaces: smtpPass.length,
          rawPassHadSpaces: /\s/.test(rawPass),
        },
        error: err?.message || 'Falha na autenticação SMTP.'
      });
    }
  });

  // Explicitly serve local spot photos and public static assets
  const publicDir = path.resolve(process.cwd(), 'public');
  const spotsPicsDir = path.join(publicDir, 'spots_pics');
  app.use('/shots_pics', express.static(spotsPicsDir, { maxAge: '30d' }));
  app.use('/spots_pics', express.static(spotsPicsDir, { maxAge: '30d' }));
  app.use(express.static(publicDir));

  // Vite middleware in development vs static serving in production
  if (process.env.NODE_ENV !== 'production') {
    const disableWatch = process.env.DISABLE_HMR === 'true' || Boolean(process.env.K_SERVICE);
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: {
          server: httpServer,
        },
        ...(disableWatch ? { watch: null } : {}),
      },
      appType: 'custom',
    });
    app.use(vite.middlewares);

    // Dynamic HTML serving with accurate SEO tags in dev mode (supports PT and EN)
    app.use('*', async (req: Request, res: Response, next) => {
      const url = req.originalUrl || req.url;
      try {
        const templatePath = path.resolve(process.cwd(), 'index.html');
        let template = fs.readFileSync(templatePath, 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        const meta = getMetaForRequest(req);
        const html = injectMetaTags(template, meta);
        res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      } catch (e: any) {
        vite.ssrFixStacktrace(e);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));

    app.get('*', (req: Request, res: Response) => {
      const url = req.path;
      const parsed = parseRoute(url, BARS_DATA, uniqueZones);
      const isEn = parsed.lang === 'EN' || req.query.lang === 'en' || req.query.lang === 'EN';

      // 1. If spot route, check pre-rendered localized file
      if (parsed.bar) {
        const city = getCitySlug(parsed.bar.zone) || 'portugal';
        const spotSlug = getSpotSlug(parsed.bar);
        
        if (isEn) {
          const enSpotPath = path.join(distPath, 'en', city, spotSlug, 'index.html');
          if (fs.existsSync(enSpotPath)) return res.sendFile(enSpotPath);
        } else {
          const ptSpotPath = path.join(distPath, city, spotSlug, 'index.html');
          if (fs.existsSync(ptSpotPath)) return res.sendFile(ptSpotPath);
        }
      } else if (parsed.zone) {
        const city = getCitySlug(parsed.zone);
        if (isEn) {
          const enCityPath = path.join(distPath, 'en', city, 'index.html');
          if (fs.existsSync(enCityPath)) return res.sendFile(enCityPath);
        } else {
          const ptCityPath = path.join(distPath, city, 'index.html');
          if (fs.existsSync(ptCityPath)) return res.sendFile(ptCityPath);
        }
      } else if (isEn) {
        const enHomePath = path.join(distPath, 'en', 'index.html');
        if (fs.existsSync(enHomePath)) return res.sendFile(enHomePath);
      }

      // 2. Fallback: dynamically inject meta tags into dist/index.html
      const templatePath = path.join(distPath, 'index.html');
      if (fs.existsSync(templatePath)) {
        const template = fs.readFileSync(templatePath, 'utf-8');
        const meta = getMetaForRequest(req);
        const html = injectMetaTags(template, meta);
        return res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      }

      return res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Hop-Map Server running on http://0.0.0.0:${PORT}`);
    // Check monthly report dispatch schedule
    checkMonthlyReportAutoDispatchScheduler();
    setInterval(checkMonthlyReportAutoDispatchScheduler, 30 * 60 * 1000); // check every 30 mins
  });
}

startServer();
