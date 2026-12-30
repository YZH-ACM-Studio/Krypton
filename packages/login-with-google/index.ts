import {
    localizeError,
    localizedErrorText,
    Context,
    ForbiddenError,
    Handler,
    Schema,
    Service,
    superagent,
    SystemModel,
    TokenModel,
    UserFacingError,
    ValidationError,
} from 'hydrooj';

function unescapedString(escapedString: string) {
    escapedString += Array.from({ length: 5 - (escapedString.length % 4) }).join('=');
    return escapedString.replace(/-/g, '+').replace(/_/g, '/');
}

function decodeJWT(idToken: string) {
    const token = idToken.split('.');
    if (token.length !== 3) throw new ForbiddenError(localizedErrorText`Invalid idToken`);
    try {
        const headerSegment = JSON.parse(Buffer.from(token[0], 'base64').toString('utf8'));
        const payloadSegment = JSON.parse(Buffer.from(token[1], 'base64').toString('utf8'));
        const signature = unescapedString(token[2]);
        return {
            dataToSign: [token[0], token[1]].join('.'),
            header: headerSegment,
            payload: payloadSegment,
            signature,
        };
    } catch (e) {
        throw new ForbiddenError(localizedErrorText`Invalid payload`);
    }
}

export default class GoogleOAuthService extends Service {
    static inject = ['oauth'];
    static Config = Schema.object({
        id: Schema.string().description('Google OAuth AppID').required(),
        secret: Schema.string().description('Google OAuth Secret').role('secret').required(),
        proxy: Schema.string().description('Google OAuth Proxy').role('proxy'),
        canRegister: Schema.boolean().default(true),
    });

    constructor(ctx: Context, config: ReturnType<typeof GoogleOAuthService.Config>) {
        super(ctx, 'oauth.google');
        ctx.oauth.provide('google', {
            text: 'Login with Google',
            name: 'Google',
            canRegister: config.canRegister,
            callback: async function callback(this: Handler, { state, code, error }) {
                if (error) {
                    const raw = Array.isArray(error) ? error[0] : error;
                    const errorText = typeof raw === 'string' ? raw : '';
                    throw localizeError(new UserFacingError(errorText), 'External service returned an error: {0}', errorText);
                }
                const [url, s] = await Promise.all([
                    SystemModel.get('server.url'),
                    TokenModel.consume(state, TokenModel.TYPE_OAUTH, {}),
                ]);
                if (!s) throw new ValidationError('token');
                const res = await superagent
                    .post('https://oauth2.googleapis.com/token')
                    .timeout({ response: 10000, deadline: 15000 })
                    .send({
                        client_id: config.id,
                        client_secret: config.secret,
                        code,
                        grant_type: 'authorization_code',
                        redirect_uri: `${url}oauth/google/callback`,
                    });
                if (typeof res.body?.id_token !== 'string' || !res.body.id_token) {
                    throw new ForbiddenError(localizedErrorText`Invalid idToken`);
                }
                const payload = decodeJWT(res.body.id_token).payload;
                if (!payload?.sub) {
                    throw new ForbiddenError(localizedErrorText`Invalid idToken`);
                }
                return {
                    _id: payload.sub.toString(),
                    email: payload.email,
                    uname: [`${payload.given_name} ${payload.family_name}`, payload.name],
                    ...(payload.locale ? { viewLang: payload.locale.replace('-', '_') } : {}),
                };
            },
            get: async function get(this: Handler) {
                const [state] = await TokenModel.add(TokenModel.TYPE_OAUTH, 600, { redirect: this.request.referer });
                const url = SystemModel.get('server.url');
                const scope = encodeURIComponent('https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile');

                this.response.redirect = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${config.id}&response_type=code&redirect_uri=${url}oauth/google/callback&scope=${scope}&state=${state}`;
            },
        });
        ctx.i18n.load('zh', {
            'Login With Google': '使用 Google 登录',
        });
    }
}
