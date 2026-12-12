import nodemailer, { type Transporter } from 'nodemailer';
import { ENV } from '../../config/env.js';

export interface SendEmailResult {
  success: boolean;
  delivered: boolean;
  isSandbox: boolean;
  message: string;
  previewUrl?: string | null;
  error?: string;
}

export class EmailService {
  private transporter: Transporter | null = null;
  private isConfigured = false;
  private isEthereal = false;
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.initPromise = this.initTransporter();
  }

  private async initTransporter() {
    if (ENV.BREVO.API_KEY) {
      console.log('[EmailService] Envío de correos por API (Brevo).');
      return;
    }
    if (ENV.SMTP && ENV.SMTP.USER && ENV.SMTP.PASSWORD) {
      const isGmail = (ENV.SMTP.HOST && ENV.SMTP.HOST.toLowerCase().includes('gmail')) ||
                      (ENV.SMTP.USER && ENV.SMTP.USER.toLowerCase().includes('gmail'));
      if (isGmail) {
        this.transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: {
            user: ENV.SMTP.USER,
            pass: ENV.SMTP.PASSWORD,
          },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
        });
        console.log(`[EmailService] Configurado transportador Gmail oficial con usuario ${ENV.SMTP.USER}`);
      } else {
        this.transporter = nodemailer.createTransport({
          host: ENV.SMTP.HOST,
          port: ENV.SMTP.PORT,
          secure: ENV.SMTP.PORT === 465,
          auth: {
            user: ENV.SMTP.USER,
            pass: ENV.SMTP.PASSWORD,
          },
          ...(ENV.SMTP.PORT === 587 ? { requireTLS: true } : {}),
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
        });
        console.log(`[EmailService] Configurado transportador SMTP (${ENV.SMTP.HOST}:${ENV.SMTP.PORT}) con usuario ${ENV.SMTP.USER}`);
      }
      this.isConfigured = true;
      this.isEthereal = false;

      // Verificación proactiva de credenciales SMTP
      this.transporter.verify((verifyErr) => {
        if (verifyErr) {
          console.error(`[EmailService] ❌ Verificación de credenciales SMTP falló: ${verifyErr.message}. Verificá el usuario y la contraseña de Aplicación en Render.`);
          this.isConfigured = false;
        } else {
          console.log(`[EmailService] ✅ Conexión SMTP verificada exitosamente. Listo para entregar correos a bandejas reales.`);
        }
      });
    } else if (ENV.NODE_ENV !== 'production') {
      // Modo Desarrollo / Fallback: Ethereal con timeout ágil o simulación por consola
      try {
        const testAccountPromise = nodemailer.createTestAccount();
        const timeoutPromise = new Promise<null>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout creación cuenta Ethereal')), 2500)
        );
        const testAccount: any = await Promise.race([testAccountPromise, timeoutPromise]);
        if (testAccount) {
          this.transporter = nodemailer.createTransport({
            host: 'smtp.ethereal.email',
            port: 587,
            secure: false,
            auth: {
              user: testAccount.user,
              pass: testAccount.pass,
            },
            connectionTimeout: 3000,
            greetingTimeout: 3000,
            socketTimeout: 4000,
          });
          this.isConfigured = false; // Ethereal es simulador, no entrega a bandejas reales
          this.isEthereal = true;
          console.log(`[EmailService] Configurado Ethereal Mail para pruebas dev (${testAccount.user})`);
        }
      } catch (err) {
        this.isConfigured = false;
        this.isEthereal = true;
        console.log('[EmailService] SMTP no configurado / Ethereal no disponible. Modo consola activado para códigos OTP.');
      }
    } else {
      console.error('[EmailService] ❌ Ni BREVO_API_KEY ni credenciales SMTP están configurados en producción.');
    }
  }

  /** Envía por la API HTTPS de Brevo. */
  private async enviarPorApi(email: string, asunto: string, html: string): Promise<SendEmailResult> {
    try {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': ENV.BREVO.API_KEY, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { name: ENV.SMTP.FROM_NAME, email: ENV.BREVO.SENDER_EMAIL },
          to: [{ email }],
          subject: asunto,
          htmlContent: html,
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return { success: true, delivered: true, isSandbox: false, message: 'Correo enviado a tu casilla.' };
    } catch (err: any) {
      console.error(`[EmailService] Error al enviar por API: ${err.message}`);
      return { success: false, delivered: false, isSandbox: false, message: 'No se pudo enviar el correo.', error: err.message };
    }
  }

  async enviarCodigoRecuperacion(email: string, nombre: string, codigo: string): Promise<SendEmailResult> {
    return this.enviarCodigo(email, nombre, codigo, 'Tu código para restablecer la contraseña es:', `Restablecer contraseña UB: ${codigo}`);
  }

  async enviarCodigoVerificacion(email: string, nombre: string, codigo: string): Promise<SendEmailResult> {
    return this.enviarCodigo(email, nombre, codigo, 'Tu código de verificación para activar tu cuenta es:', `Tu código de verificación UB: ${codigo}`);
  }

  private async enviarCodigo(email: string, nombreUsuario: string, codigo: string, texto: string, asunto: string): Promise<SendEmailResult> {
    const nombre = nombreUsuario.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const htmlContent = `
      <div style="font-family: Arial, sans-serif; background-color: #1e281d; color: #ffffff; padding: 30px; border-radius: 12px; max-width: 500px; margin: auto;">
        <h2 style="color: #65c556; text-align: center; margin-bottom: 20px;">Complejo Deportivo UB</h2>
        <p style="font-size: 15px;">Hola <strong>${nombre}</strong>,</p>
        <p style="font-size: 14px; color: #d1d5db;">${texto}</p>
        <div style="background-color: #293827; border: 2px solid #65c556; border-radius: 10px; text-align: center; padding: 18px; margin: 25px 0;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #65c556;">${codigo}</span>
        </div>
        <p style="font-size: 12px; color: #9ca3af;">Este código es de un solo uso y vencerá en 15 minutos.</p>
        <hr style="border: none; border-top: 1px solid #5a7056; margin: 20px 0;" />
        <p style="font-size: 11px; color: #6b7280; text-align: center;">Proyecto de Construcción de Software • Universidad de Belgrano</p>
      </div>
    `;

    if (this.initPromise) {
      try {
        await Promise.race([
          this.initPromise,
          new Promise((resolve) => setTimeout(resolve, 3000))
        ]);
      } catch {
        // Ignorar demoras en la inicialización
      }
    }

    if (ENV.BREVO.API_KEY) return this.enviarPorApi(email, asunto, htmlContent);

    // Nunca exponer códigos OTP ni secretos en logs de producción o cuando hay SMTP real configurado.
    const puedeLoguearOtpEnConsola = ENV.NODE_ENV !== 'production' && (this.isEthereal || !this.isConfigured);
    if (puedeLoguearOtpEnConsola) {
      console.log('\n======================================================');
      console.log(`📧 [EMAIL OTP] Destinatario: ${email}`);
      console.log(`🔑 CÓDIGO OTP: ${codigo}`);
      console.log(`ℹ️  [Modo Pruebas / Dev] El sistema está usando simulación local.`);
      console.log(`⚠️  Nota: Sin SMTP configurado, los correos NO se entregan a bandejas reales.`);
      if (ENV.AUTH?.OTP_MASTER_CODE) {
        console.log(`💡 Para validar: ingresá el código ${codigo} o el bypass maestro ${ENV.AUTH.OTP_MASTER_CODE}.`);
      } else {
        console.log(`💡 Para validar: ingresá el código ${codigo}.`);
      }
      console.log('======================================================\n');
    }

    if (!this.transporter) {
      if (ENV.NODE_ENV === 'production') {
        console.error('[EmailService] ❌ No hay transportador de correo configurado en producción (BREVO_API_KEY o SMTP).');
        return {
          success: false,
          delivered: false,
          isSandbox: false,
          message: 'Servicio de correo no disponible en producción.',
          error: 'EMAIL_NOT_CONFIGURED',
        };
      }
      return {
        success: true,
        delivered: false,
        isSandbox: true,
        message: 'Código generado en modo consola/dev.',
      };
    }

    try {
      const sender = `${ENV.SMTP.FROM_NAME || 'Complejo Deportivo UB'} <${ENV.SMTP.USER || ENV.SMTP.FROM_EMAIL || 'no-reply@complejoub.com'}>`;
      const sendPromise = this.transporter.sendMail({
        from: sender,
        to: email,
        subject: asunto,
        html: htmlContent,
      });

      const timeoutPromise = new Promise<{ timedOut: true }>((resolve) =>
        setTimeout(() => resolve({ timedOut: true }), 12000)
      );

      const result: any = await Promise.race([sendPromise, timeoutPromise]);
      if (result && result.timedOut) {
        console.warn(`[EmailService] ⏱️ Timeout (12s) al conectar con SMTP para enviar a ${email}.`);
        return {
          success: false,
          delivered: false,
          isSandbox: this.isEthereal,
          message: 'El servidor de correo tardó demasiado en responder.',
          error: 'TIMEOUT_SMTP',
        };
      }

      if (this.isEthereal && result) {
        const previewUrl = nodemailer.getTestMessageUrl(result);
        if (previewUrl) {
          console.log(`🔗 [Previsualización Ethereal Mail]: ${previewUrl}`);
        }
        return {
          success: true,
          delivered: false,
          isSandbox: true,
          message: 'Código despachado en entorno de pruebas Ethereal.',
          previewUrl: previewUrl || null,
        };
      } else {
        console.log(`✅ [EmailService] Correo aceptado y entregado exitosamente vía SMTP a ${email} (${result?.response || 'OK'})`);
        return {
          success: true,
          delivered: true,
          isSandbox: false,
          message: 'Correo entregado exitosamente a tu casilla de correo.',
        };
      }
    } catch (err: any) {
      console.error(`[EmailService] ❌ Error SMTP al enviar email a ${email}: ${err.message}`);
      return {
        success: false,
        delivered: false,
        isSandbox: this.isEthereal,
        message: `Error al enviar correo por SMTP: ${err.message}`,
        error: err.message,
      };
    }
  }
}

export const emailService = new EmailService();
