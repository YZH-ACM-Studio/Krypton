import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { UserSettingsPage } from '../src/pages/user-account-settings-page';

function makeSettingsBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-12T08:00:00Z',
    user: {
      id: 11,
      name: 'student',
      mail: 'student@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canTeach: false,
    },
    domain: { id: 'system', name: 'System', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/home/domain',
      messages: '/home/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/home/settings',
      security: '/home/security',
      files: '/home/files',
      records: '/record',
      domainDashboard: '/domain/dashboard',
      domainPermission: '/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      trainingDetail: '/training/__TID__',
      discussionDetail: '/discuss/__DID__',
      discussionNode: '/discuss/node/__TYPE__/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName: 'home_settings.html', data },
  };
}

describe('external rating form guards in UserSettingsPage (#35:BUG-T08-D-7, #59:T08-B3)', () => {
  it('disables and unchecks public visibility when handle is empty or cleared', () => {
    render(
      <BootstrapProvider
        bootstrap={makeSettingsBootstrap({
          category: 'account',
          current: {},
          settings: [],
          externalRatingBound: true,
          externalRating: {
            bound: true,
            codeforces: { handle: 'tourist', rating: 3300, publicShow: true },
            nowcoder: { handle: '', rating: null, publicShow: false },
          },
          studentBinding: { bound: true, realName: '学生', studentId: 'S01', schoolName: 'S1' },
        })}
      >
        <UserSettingsPage />
      </BootstrapProvider>,
    );

    const switches = screen.getAllByRole('switch') as HTMLInputElement[];
    const cfSwitch = switches[0];
    const ncSwitch = switches[1];
    expect(cfSwitch.checked).toBe(true);
    expect(cfSwitch.disabled).toBe(false);
    expect(ncSwitch.checked).toBe(false);
    expect(ncSwitch.disabled).toBe(true);

    const cfInput = screen.getByPlaceholderText('tourist') as HTMLInputElement;
    const form = cfInput.closest('form') as HTMLFormElement;
    fireEvent.change(cfInput, { target: { value: '' } });

    expect(cfSwitch.checked).toBe(false);
    expect(cfSwitch.disabled).toBe(true);
    const submitted = new FormData(form);
    expect(submitted.get('codeforcesHandle')).toBe('');
    expect(submitted.has('codeforcesRatingPublic')).toBe(false);
  });

  it('omits unchanged handles from native form submission on visibility-only toggles', () => {
    render(
      <BootstrapProvider
        bootstrap={makeSettingsBootstrap({
          category: 'account',
          current: {},
          settings: [],
          externalRatingBound: true,
          externalRating: {
            bound: true,
            codeforces: { handle: 'tourist', rating: 3300, publicShow: false },
            nowcoder: { handle: '', rating: null, publicShow: false },
          },
          studentBinding: { bound: true, realName: '学生', studentId: 'S01', schoolName: 'S1' },
        })}
      >
        <UserSettingsPage />
      </BootstrapProvider>,
    );

    const cfInput = screen.getByPlaceholderText('tourist') as HTMLInputElement;
    const cfSwitch = screen.getAllByRole('switch')[0] as HTMLInputElement;
    const form = cfInput.closest('form') as HTMLFormElement;

    // Toggling visibility only does not submit unchanged handles
    fireEvent.click(cfSwitch);
    expect(cfSwitch.checked).toBe(true);
    const flagOnly = new FormData(form);
    expect(flagOnly.has('codeforcesHandle')).toBe(false);
    expect(flagOnly.has('nowcoderName')).toBe(false);
    expect(flagOnly.get('codeforcesRatingPublic')).toBe('on');

    // Changing handle re-enables handle submission
    fireEvent.change(cfInput, { target: { value: 'Petr' } });
    const withNewHandle = new FormData(form);
    expect(withNewHandle.get('codeforcesHandle')).toBe('Petr');
  });
});
