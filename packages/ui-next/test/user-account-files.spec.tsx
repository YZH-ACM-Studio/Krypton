import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { UserFilesPage } from '../src/pages/user-account-files-page';

function filesBootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-14T00:00:00.000Z',
    user: { id: 5, name: 'alice', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      settings: '/home/settings',
      security: '/home/security',
      messages: '/home/messages',
      files: '/file',
      userDetail: '/user/__UID__',
    } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'home_files.html',
      data: {
        files: [{ name: 'notes.pdf', size: 2048 }],
      },
    },
  };
}

describe('userAccountPage FilesPanel upload operation', () => {
  it('submits operation=upload_file on the personal file upload form so /file does not return 405', () => {
    const { container } = render(
      <BootstrapProvider bootstrap={filesBootstrap()}>
        <UserFilesPage />
      </BootstrapProvider>,
    );

    const uploadForm = container.querySelector('form[enctype="multipart/form-data"]');
    expect(uploadForm).not.toBeNull();
    expect(uploadForm?.getAttribute('method')).toBe('post');

    const operationInput = uploadForm?.querySelector('input[type="hidden"][name="operation"]') as HTMLInputElement | null;
    expect(operationInput).not.toBeNull();
    expect(operationInput?.value).toBe('upload_file');

    const filenameInput = uploadForm?.querySelector('input[name="filename"]') as HTMLInputElement | null;
    expect(filenameInput).not.toBeNull();
    fireEvent.change(filenameInput!, { target: { value: 'report.txt' } });

    const formData = new FormData(uploadForm as HTMLFormElement);
    expect(formData.get('operation')).toBe('upload_file');
    expect(formData.get('filename')).toBe('report.txt');
  });
});
