// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileUploader, uploadErrorMessage } from '../src/components/uploader';
import { readUploadedFile } from './read-uploaded-file';

interface XhrListenerMap {
  [event: string]: Array<(ev?: unknown) => void>;
}

class FakeXMLHttpRequest {
  static requests: Array<{ method: string; url: string; body: unknown }> = [];
  static nextStatus = 200;
  static nextResponseText = JSON.stringify({ ok: true });

  method = '';
  url = '';
  status = 0;
  statusText = '';
  responseText = '';
  response: unknown = '';
  responseType = '';
  withCredentials = false;
  timeout = 0;
  readyState = 0;
  headers: Record<string, string> = {};
  onload: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onabort: ((ev?: unknown) => void) | null = null;
  ontimeout: ((ev?: unknown) => void) | null = null;
  upload: {
    onprogress: ((ev?: unknown) => void) | null;
    addEventListener: (event: string, cb: (ev?: unknown) => void) => void;
    removeEventListener: (event: string, cb: (ev?: unknown) => void) => void;
  };

  private listeners: XhrListenerMap = {};
  private uploadListeners: XhrListenerMap = {};

  constructor() {
    this.upload = {
      onprogress: null,
      addEventListener: (event, cb) => {
        (this.uploadListeners[event] ||= []).push(cb);
      },
      removeEventListener: (event, cb) => {
        this.uploadListeners[event] = (this.uploadListeners[event] || []).filter((fn) => fn !== cb);
      },
    };
  }

  addEventListener(event: string, cb: (ev?: unknown) => void) {
    (this.listeners[event] ||= []).push(cb);
  }

  removeEventListener(event: string, cb: (ev?: unknown) => void) {
    this.listeners[event] = (this.listeners[event] || []).filter((fn) => fn !== cb);
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }

  getAllResponseHeaders() {
    return 'content-type: application/json\r\n';
  }

  getResponseHeader(name: string) {
    return name.toLowerCase() === 'content-type' ? 'application/json' : null;
  }

  abort() {
    this.onabort?.();
    for (const cb of this.listeners.abort || []) cb();
  }

  send(body?: unknown) {
    FakeXMLHttpRequest.requests.push({ method: this.method, url: this.url, body });
    const status = FakeXMLHttpRequest.nextStatus;
    const responseText = FakeXMLHttpRequest.nextResponseText;
    queueMicrotask(() => {
      this.status = status;
      this.statusText = status < 400 ? 'OK' : 'Error';
      this.responseText = responseText;
      this.response = responseText;
      this.readyState = 4;
      const event = { target: this };
      this.onload?.(event);
      for (const cb of this.listeners.load || []) cb(event);
    });
  }
}

function selectFiles(container: HTMLElement, files: File[]) {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('file input missing');
  fireEvent.change(input, { target: { files } });
}

describe('fileUploader batch rejection and localized errors (F07)', () => {
  beforeEach(() => {
    FakeXMLHttpRequest.requests = [];
    FakeXMLHttpRequest.nextStatus = 200;
    FakeXMLHttpRequest.nextResponseText = JSON.stringify({ ok: true });
    vi.stubGlobal('XMLHttpRequest', FakeXMLHttpRequest);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['testdata', 'CONFIG.YML', '"1_000"'],
    ['testdata', 'config.yaml', '"1_000"'],
    ['additional_file', 'config.yaml', '1_000'],
    ['testdata', 'input.yml', '1_000'],
  ])('quotes hints only in testdata configurations during upload of %s/%s', async (type, name, hint) => {
    const onUploaded = vi.fn();
    const { container } = render(<FileUploader endpoint="/p/P1000/files" meta={{ type }} onUploaded={onUploaded} />);
    const source = 'subtasks: [{cases: [{hint: 1_000}]}] # keep\r\n';
    selectFiles(container, [new File([source], name, { type: 'text/yaml' })]);
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(name, { ok: true }));
    const { body } = FakeXMLHttpRequest.requests[0];
    if (!(body instanceof FormData)) throw new Error('缺少上传表单');
    expect(body.get('type')).toBe(type);
    expect(await readUploadedFile(body, name)).toBe(source.replace('1_000', hint));
  });

  it('localizes Uppy restriction errors in uploadErrorMessage', () => {
    const typeError = Object.assign(new Error('You can only upload: .pdf'), { isRestriction: true, isUserFacing: true });
    expect(uploadErrorMessage(typeError)).toBe('仅支持上传以下类型：.pdf');

    const sizeError = Object.assign(new Error('huge.pdf exceeds maximum allowed size of 1 MB'), { isRestriction: true, isUserFacing: true });
    expect(uploadErrorMessage(sizeError)).toBe('huge.pdf 超过单个文件大小上限 1 MB');

    const countError = Object.assign(new Error('You can only upload 1 file'), { isRestriction: true, isUserFacing: true });
    expect(uploadErrorMessage(countError)).toBe('最多只能上传 1 个文件');

    const hiddenRestriction = Object.assign(new Error('internal'), { isRestriction: true, isUserFacing: false });
    expect(uploadErrorMessage(hiddenRestriction, '默认错误')).toBe('默认错误');
  });

  it('stops before sending a config with an ambiguous shared row and reports its location', async () => {
    const onBatchComplete = vi.fn();
    const { container } = render(<FileUploader endpoint="/p/P1000/files" meta={{ type: 'testdata' }} onBatchComplete={onBatchComplete} />);
    const source = 'cases: [&row {hint: 2026-12-27}]\nother: *row';
    selectFiles(container, [new File([source], 'config.yaml')]);
    expect(await screen.findByRole('alert')).toHaveTextContent(/config\.yaml.*cases\[0\]\.hint.*\*row/);
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
    expect(onBatchComplete).not.toHaveBeenCalled();
  });

  it('does not start upload or trigger onBatchComplete on a pure-rejection batch', async () => {
    const onBatchComplete = vi.fn();
    const onUploaded = vi.fn();
    const { container } = render(
      <FileUploader
        endpoint="/upload"
        accept={['.pdf']}
        maxFileSize={1024}
        onUploaded={onUploaded}
        onBatchComplete={onBatchComplete}
      />,
    );

    const invalid = new File(['bad'], 'evil.exe', { type: 'application/octet-stream' });
    selectFiles(container, [invalid]);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('仅支持上传以下类型：.pdf');
    expect(FakeXMLHttpRequest.requests).toHaveLength(0);
    expect(onUploaded).not.toHaveBeenCalled();
    expect(onBatchComplete).not.toHaveBeenCalled();
  });

  it('uploads accepted files in a mixed batch but suppresses onBatchComplete so rejection errors stay visible', async () => {
    const onBatchComplete = vi.fn();
    const onUploaded = vi.fn();
    const { container } = render(
      <FileUploader
        endpoint="/upload"
        accept={['.pdf']}
        maxFileSize={1024}
        onUploaded={onUploaded}
        onBatchComplete={onBatchComplete}
      />,
    );

    const valid = new File(['ok'], 'report.pdf', { type: 'application/pdf' });
    const invalid = new File(['x'.repeat(2048)], 'oversized.pdf', { type: 'application/pdf' });
    selectFiles(container, [valid, invalid]);

    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('report.pdf', { ok: true }));
    expect(FakeXMLHttpRequest.requests).toHaveLength(1);
    expect(onBatchComplete).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('oversized.pdf 超过单个文件大小上限');
  });

  it('triggers onBatchComplete for an all-valid batch and after recovering from an earlier rejection', async () => {
    const onBatchComplete = vi.fn();
    const onUploaded = vi.fn();
    const { container } = render(
      <FileUploader
        endpoint="/upload"
        accept={['.pdf']}
        maxFileSize={1024}
        onUploaded={onUploaded}
        onBatchComplete={onBatchComplete}
      />,
    );

    // First drop: pure rejection.
    selectFiles(container, [new File(['bad'], 'note.txt', { type: 'text/plain' })]);
    expect(await screen.findByRole('alert')).toHaveTextContent('仅支持上传以下类型：.pdf');
    expect(onBatchComplete).not.toHaveBeenCalled();

    // Second drop: valid file succeeds and triggers onBatchComplete.
    selectFiles(container, [new File(['good'], 'valid.pdf', { type: 'application/pdf' })]);
    await waitFor(() => expect(onBatchComplete).toHaveBeenCalledTimes(1));
    expect(onUploaded).toHaveBeenCalledWith('valid.pdf', { ok: true });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('preserves /d/:domainId/ prefix via domainPath without double-prefixing', async () => {
    window.history.replaceState(null, '', '/d/cs101/course/abc/edit');
    try {
      const onUploaded = vi.fn();
      const first = render(<FileUploader endpoint="/course/abc/file" onUploaded={onUploaded} />);
      selectFiles(first.container, [new File(['slide'], 'a.pdf', { type: 'application/pdf' })]);
      await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('a.pdf', { ok: true }));
      expect(FakeXMLHttpRequest.requests[0]?.url).toBe('/d/cs101/course/abc/file');
      first.unmount();

      FakeXMLHttpRequest.requests = [];
      const second = render(<FileUploader endpoint="/d/cs101/course/abc/file" onUploaded={onUploaded} />);
      selectFiles(second.container, [new File(['slide'], 'b.pdf', { type: 'application/pdf' })]);
      await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('b.pdf', { ok: true }));
      expect(FakeXMLHttpRequest.requests[0]?.url).toBe('/d/cs101/course/abc/file');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
