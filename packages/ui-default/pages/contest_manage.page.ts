import $ from 'jquery';
import { ActionDialog } from 'vj/components/dialog';
import Notification from 'vj/components/notification';
import { NamedPage } from 'vj/misc/Page';
import { i18n, request, tpl } from 'vj/utils';

const page = new NamedPage('contest_manage', () => {
  $(document).on('click', '[name="set_score"]', async (ev) => {
    const $link = $(ev.currentTarget);
    const $table = $link.closest('table');
    const legacyPaperVersion = $table.attr('data-legacy-paper-version');
    const pid = $link.data('pid');
    const dialog = new ActionDialog({
      $body: tpl`
      <div class="row"><div class="columns">
        <h1>${i18n('Set Score for Contest')}</h1>
      </div></div>
      <div class="row"><div class="columns">
        <label>
          ${i18n('score')}
          <div class="textbox-container">
            <input class="textbox" type="number" step="1" name="score" data-autofocus value="${$link.data('score')}"></input>
          </div>
        </label>
      </div></div>
      `,
      onDispatch(action) {
        if (action !== 'ok') return true;
        const input = dialog.$dom.find('[name="score"]');
        const score = Number(input.val());
        if (!Number.isSafeInteger(score) || score <= 0) {
          input.focus();
          Notification.error(i18n('Invalid score'));
          return false;
        }
        return true;
      },
    });
    if (await dialog.open() !== 'ok') return;
    const score = Number(dialog.$dom.find('[name="score"]').val());
    try {
      const saved = await request.post('', {
        operation: 'set_score',
        pid,
        score,
        legacyPaperVersion,
      });
      if (legacyPaperVersion !== undefined) {
        if (typeof saved?.legacyPaperVersion !== 'string' || !/^[a-f0-9]{64}$/.test(saved.legacyPaperVersion)) {
          throw new Error('服务器没有返回有效的试卷版本，请刷新页面核对分值。');
        }
        $table.attr('data-legacy-paper-version', saved.legacyPaperVersion);
      }
      $link.text(score).data('score', score);
      Notification.success('分值已更新。');
    } catch (e) {
      Notification.error(e.message);
    }
  });
});

export default page;
