import {
  ContestModel,
  Context,
  Handler,
  ObjectId,
  param,
  PERM,
  PRIV,
  ProblemModel,
  Schema,
  SystemModel,
  Types,
  UserModel,
  ValidationError,
} from 'hydrooj';
import convert from 'schemastery-jsonschema';
import markdown from './backendlib/markdown';
import { TemplateService } from './backendlib/template';

class LegacyModeHandler extends Handler {
  noCheckPermView = true;

  @param('legacy', Types.Boolean)
  @param('nohint', Types.Boolean)
  async get({}, legacy = false, nohint = false) {
    this.session.legacy = legacy;
    this.session.nohint = nohint;
    this.back();
  }
}

const MAX_MARKDOWN_LENGTH = 64 * 1024;
const MAX_MARKDOWN_DOLLARS = 400;

function assertSafeMarkdownInput(text: unknown, field = 'text'): asserts text is string {
  if (typeof text !== 'string' || text.length > MAX_MARKDOWN_LENGTH) throw new ValidationError(field);
  if ((text.match(/\$/g)?.length ?? 0) > MAX_MARKDOWN_DOLLARS) throw new ValidationError(field);
}

class MarkdownHandler extends Handler {
  noCheckPermView = true;

  async post({ text, inline = false }) {
    await this.limitRate('markdown_render', 60, 60);
    assertSafeMarkdownInput(text, 'text');
    const useInline = Boolean(inline);
    this.response.body = useInline ? markdown.renderInline(text) : markdown.render(text);
    this.response.type = 'text/html';
    this.response.status = 200;
  }
}

class SystemConfigSchemaHandler extends Handler {
  async get() {
    const schema = convert(Schema.intersect(this.ctx.setting.settings) as any, true);
    this.response.body = schema;
  }
}

class RichMediaHandler extends Handler {
  async renderUser(domainId, payload) {
    let d = payload.domainId || domainId;
    const cur = payload.domainId ? await UserModel.getById(payload.domainId, this.user._id) : this.user;
    if (!cur.hasPerm(PERM.PERM_VIEW)) d = domainId;
    const udoc = Number.isNaN(+payload.id) ? await UserModel.getByUname(d, payload.id) : await UserModel.getById(d, +payload.id);
    return await this.renderHTML('partials/user.html', { udoc });
  }

  async renderProblem(domainId, payload) {
    const cur = payload.domainId ? await UserModel.getById(payload.domainId, this.user._id) : this.user;
    const pdoc = (await ProblemModel.getViewableAuthorized(payload.domainId || domainId, payload.id, cur)) || ProblemModel.default;
    return await this.renderHTML('partials/problem.html', { pdoc });
  }

  async renderContest(domainId, payload) {
    const cur = payload.domainId ? await UserModel.getById(payload.domainId, this.user._id) : this.user;
    const tdoc = cur.hasPerm(PERM.PERM_VIEW | PERM.PERM_VIEW_CONTEST)
      ? await ContestModel.get(payload.domainId || domainId, new ObjectId(payload.id))
      : null;
    if (tdoc) return await this.renderHTML('partials/contest.html', { tdoc });
    return '';
  }

  async renderHomework(domainId, payload) {
    const cur = payload.domainId ? await UserModel.getById(payload.domainId, this.user._id) : this.user;
    const tdoc = cur.hasPerm(PERM.PERM_VIEW | PERM.PERM_VIEW_HOMEWORK)
      ? await ContestModel.get(payload.domainId || domainId, new ObjectId(payload.id))
      : null;
    if (tdoc) return await this.renderHTML('partials/homework.html', { tdoc });
    return '';
  }

  async post({ domainId, items }) {
    const res: any[] = [];
    for (const item of items || []) {
      if (item.domainId && item.domainId === domainId) delete item.domainId;
      if (item.type === 'user') res.push(this.renderUser(domainId, item).catch(() => ''));
      else if (item.type === 'problem') res.push(this.renderProblem(domainId, item).catch(() => ''));
      else if (item.type === 'contest') res.push(this.renderContest(domainId, item).catch(() => ''));
      else if (item.type === 'homework') res.push(this.renderHomework(domainId, item).catch(() => ''));
      else res.push('');
    }
    this.response.body = await Promise.all(res);
  }
}

export function isUiNextEnabled(ctx: Context): boolean {
  if ((ctx.server as any)?.renderers?.next) return true;
  const addons = (global as any).addons;
  if (addons && typeof addons === 'object') {
    if (Object.hasOwn(addons, 'ui-next') || Object.hasOwn(addons, '@hydrooj/ui-next')) return true;
    for (const dir of Object.values(addons)) {
      if (typeof dir === 'string' && /(?:^|[\\/])ui-next(?:[\\/]|$)/.test(dir)) return true;
    }
  }
  return false;
}

export const name = 'ui-default';
export const Config = Schema.object({
  serviceWorker: Schema.object({
    preload: Schema.string().default(''),
    assets: Schema.array(Schema.string()).default([]),
    domains: Schema.array(Schema.string()).default([]),
  })
    .description('Service worker optimization settings')
    .experimental(),
});

export function apply(ctx: Context, config: ReturnType<typeof Config>) {
  ctx.inject(['setting'], () => {
    ctx.Route('config_schema', '/manage/config/schema.json', SystemConfigSchemaHandler, PRIV.PRIV_EDIT_SYSTEM);
  });
  if (process.env.HYDRO_CLI) return;
  ctx.Route('markdown', '/markdown', MarkdownHandler);
  ctx.on('handler/after/DiscussionRaw', async (that) => {
    if (that.args.render && that.response.type === 'text/markdown') {
      await that.limitRate('markdown_render', 60, 60);
      assertSafeMarkdownInput(that.response.body, 'text');
      that.response.type = 'text/html';
      that.response.body = await markdown.render(that.response.body);
    }
  });
  if (isUiNextEnabled(ctx)) return;
  ctx.Route('set_legacy', '/legacy', LegacyModeHandler);
  ctx.Route('media', '/media', RichMediaHandler);
  ctx.on('handler/after', async (that) => {
    that.UiContext.SWConfig = {
      preload: config.serviceWorker.preload,
      hosts: [`http://${that.request.host}`, `https://${that.request.host}`, SystemModel.get('server.url'), SystemModel.get('server.cdn')],
      assets: config.serviceWorker.assets,
      domains: config.serviceWorker.domains,
    };
  });
  ctx.plugin(TemplateService);
  ctx.plugin(require('./backendlib/builder'));
}
