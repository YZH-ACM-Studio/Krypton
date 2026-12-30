/**
 * KryptonUploader — wrappers around Uppy that match the rest of the
 * Krypton UI instead of using Uppy's stock Dashboard widget.
 *
 * Two modes:
 *   - `AvatarUpload`: pick a single image, square-crop in a canvas with
 *     drag/zoom, upload via XHR with field name `file`. Used by the
 *     settings page to set the user's avatar.
 *   - `FileUploader`: drag-drop pool for multiple files (testdata,
 *     attachments). Renders our own progress bars.
 */

import Uppy, { type Meta } from '@uppy/core';
import XHRUpload, { type XhrUploadOpts } from '@uppy/xhr-upload';
import { Crop, Loader2, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, formatHydroErrorResponse, readHydroResponseError } from '@/lib/error-presenter';
import { fileUploaderAllowedMetaFields, isConfigYamlFilename } from '@/lib/file-uploader-meta';
import { makeInitials } from '@/lib/format';
import { readToken } from '@/lib/read-token';

/** Hydro upload endpoints answer with a parsed JSON object (see getResponseData). */
type UploadResponseBody = Record<string, unknown>;

class HydroUploadResponseError extends Error {
  override name = 'HydroUploadResponseError';
}

function parseHydroUploadResponse(xhr: XMLHttpRequest): UploadResponseBody {
  const responseText = xhr.responseText || '';
  if (!responseText.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(responseText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as UploadResponseBody) : {};
  } catch {
    return {};
  }
}

function assertHydroUploadResponse(xhr: XMLHttpRequest): void {
  if (xhr.status < 400) return;
  throw new HydroUploadResponseError(formatHydroErrorResponse(xhr.responseText || '', xhr.status, '上传失败'));
}

const UPPY_LOCALE = {
  pluralize: (n: number) => (n === 1 ? 0 : 1),
  strings: {
    youCanOnlyUploadX: {
      0: '最多只能上传 %{smart_count} 个文件',
      1: '最多只能上传 %{smart_count} 个文件',
    },
    youHaveToAtLeastSelectX: {
      0: '至少需要选择 %{smart_count} 个文件',
      1: '至少需要选择 %{smart_count} 个文件',
    },
    aggregateExceedsSize: '所选文件总大小 %{size} 超过限制 %{sizeAllowed}',
    exceedsSize: '%{file} 超过单个文件大小上限 %{size}',
    inferiorSize: '文件小于允许的最小大小 %{size}',
    youCanOnlyUploadFileTypes: '仅支持上传以下类型：%{types}',
    noMoreFilesAllowed: '已达到文件数量上限，无法继续添加',
    noDuplicates: '文件「%{fileName}」已在上传队列中，无法重复添加',
    missingRequiredMetaField: '缺少必需的上传参数',
    missingRequiredMetaFieldOnFile: '%{fileName} 缺少必需的上传参数',
    unnamed: '未命名文件',
  },
};

function isUppyRestrictionError(error: unknown): error is Error & { isRestriction: true; isUserFacing?: boolean } {
  if (!(error instanceof Error)) return false;
  const candidate = error as { isRestriction?: unknown; isUserFacing?: unknown };
  return candidate.isRestriction === true && candidate.isUserFacing !== false;
}

function localizeUppyRestrictionMessage(raw: string): string {
  const message = raw.trim();
  if (!message) return '';
  const exceedsMarker = ' exceeds maximum allowed size of ';
  const exceedsIndex = message.indexOf(exceedsMarker);
  if (exceedsIndex > 0) {
    const file = message.slice(0, exceedsIndex).trim();
    const size = message.slice(exceedsIndex + exceedsMarker.length).trim();
    if (file && size) return `${file} 超过单个文件大小上限 ${size}`;
  }
  const typesPrefix = 'You can only upload:';
  if (message.startsWith(typesPrefix)) {
    const types = message.slice(typesPrefix.length).trim();
    if (types) return `仅支持上传以下类型：${types}`;
  }
  let match = /^You can only upload (\d+) files?$/.exec(message);
  if (match) return `最多只能上传 ${match[1]} 个文件`;
  match = /^You have to select at least (\d+) files?$/.exec(message);
  if (match) return `至少需要选择 ${match[1]} 个文件`;
  const aggregatePrefix = 'You selected ';
  const aggregateMarker = ' of files, but maximum allowed size is ';
  if (message.startsWith(aggregatePrefix)) {
    const markerIndex = message.indexOf(aggregateMarker, aggregatePrefix.length);
    if (markerIndex > aggregatePrefix.length) {
      const size = message.slice(aggregatePrefix.length, markerIndex);
      const limit = message.slice(markerIndex + aggregateMarker.length);
      if (size && limit) return `所选文件总大小 ${size} 超过限制 ${limit}`;
    }
  }
  const inferiorPrefix = 'This file is smaller than the allowed size of ';
  if (message.startsWith(inferiorPrefix)) {
    const size = message.slice(inferiorPrefix.length);
    if (size) return `文件小于允许的最小大小 ${size}`;
  }
  if (message === 'Cannot add more files') return '已达到文件数量上限，无法继续添加';
  const duplicatePrefix = "Cannot add the duplicate file '";
  const duplicateSuffix = "', it already exists";
  if (message.startsWith(duplicatePrefix) && message.endsWith(duplicateSuffix)) {
    const name = message.slice(duplicatePrefix.length, -duplicateSuffix.length);
    if (name) return `文件「${name}」已在上传队列中，无法重复添加`;
  }
  const missingMetaPrefix = 'Missing required meta fields in ';
  if (message.startsWith(missingMetaPrefix)) {
    const name = message.slice(missingMetaPrefix.length);
    if (name) return `${name} 缺少必需的上传参数`;
  }
  if (message === 'Missing required meta fields') return '缺少必需的上传参数';
  return message;
}

export function uploadErrorMessage(error: unknown, fallback = '上传失败'): string {
  if (error instanceof HydroUploadResponseError) return error.message;
  if (isUppyRestrictionError(error)) {
    const localized = localizeUppyRestrictionMessage(error.message);
    if (localized) return localized;
  }
  return fallback;
}

/* ────────────────────────────────────────────────────────────────── */
/*  AvatarUpload — pick → square-crop → upload                        */
/* ────────────────────────────────────────────────────────────────── */

export interface AvatarUploadProps {
  /** Current uname for initials fallback */
  uname: string;
  /** Current avatar URL */
  currentUrl?: string | null;
  /** Endpoint: defaults to /home/avatar */
  endpoint?: string;
  /** Field name on the multipart POST */
  fieldName?: string;
  /** Size of the on-screen avatar preview in px */
  size?: number;
  /** Output crop size — image is exported at this square resolution */
  outputSize?: number;
  /** Triggered after upload succeeds */
  onUploaded?: (newUrl: string) => void;
  /** Triggered to allow caller to set non-file avatars (gravatar/qq/url) */
  onSetProvider?: (avatarSpec: string) => void;
  className?: string;
}

export function AvatarUpload({
  uname,
  currentUrl,
  endpoint = '/home/avatar',
  fieldName = 'file',
  size = 96,
  outputSize = 256,
  onUploaded,
  onSetProvider,
  className,
}: AvatarUploadProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [showProviderTab, setShowProviderTab] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const openPicker = () => fileInputRef.current?.click();

  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!/^image\//.test(f.type)) {
      setErrorMsg('请选择图片文件');
      return;
    }
    if (f.size > 8 * 1024 * 1024) {
      setErrorMsg('图片不能超过 8MB');
      return;
    }
    setErrorMsg(null);
    setPickedFile(f);
    const url = URL.createObjectURL(f);
    setPreviewUrl(url);
    // Reset the input so picking the same file twice re-fires onChange.
    e.target.value = '';
  };

  // Release object URLs when no longer needed
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const closeCrop = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPickedFile(null);
    setPreviewUrl(null);
    setErrorMsg(null);
  };

  const handleCroppedBlob = async (blob: Blob) => {
    setBusy(true);
    setErrorMsg(null);
    let uppy: Uppy | null = null;
    try {
      // Hand off to a one-shot Uppy instance so XHR mechanics (CSRF, retry,
      // progress) are handled the same way as multi-file uploads.
      uppy = new Uppy({
        autoProceed: false,
        restrictions: { maxFileSize: 8 * 1024 * 1024, maxNumberOfFiles: 1 },
      }).use(XHRUpload, {
        endpoint,
        fieldName,
        formData: true,
        method: 'POST',
        withCredentials: true,
        headers: { Accept: 'application/json' },
        getResponseData: parseHydroUploadResponse,
        onAfterResponse: assertHydroUploadResponse,
      });
      let uploadError: unknown;
      uppy.once('upload-error', (_file, error) => {
        uploadError = error;
      });
      uppy.addFile({
        name: 'avatar.png',
        type: 'image/png',
        data: blob,
      });
      const result = await uppy.upload();
      if (result?.failed?.length) {
        throw uploadError instanceof HydroUploadResponseError ? uploadError : new Error('上传失败');
      }
      // Bust the avatar cache so the new image shows immediately
      const bust = `?v=${Date.now()}`;
      onUploaded?.(currentUrl ? currentUrl.split('?')[0] + bust : `/file/0/.avatar.png${bust}`);
      closeCrop();
      // Reload the page so user.avatarUrl re-resolves everywhere
      window.location.reload();
    } catch (e) {
      setErrorMsg(uploadErrorMessage(e));
    } finally {
      uppy?.destroy();
      setBusy(false);
    }
  };

  return (
    <div className={cn('flex flex-col items-start gap-3', className)}>
      <div className="flex items-center gap-4">
        {/* ds-allow DS005: 头像热区尺寸来自 size 属性，Button 只有固定三档高度，圆形预览做不到 */}
        <button
          type="button"
          onClick={openPicker}
          className="group relative overflow-hidden rounded-full ring-2 ring-transparent outline-none hover:ring-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          style={{ width: size, height: size }}
          title="更换头像"
          aria-label="更换头像"
        >
          <Avatar className="size-full">
            {currentUrl ? <AvatarImage src={currentUrl} alt={uname} /> : null}
            <AvatarFallback className="text-lg">{makeInitials(uname || '?')}</AvatarFallback>
          </Avatar>
          <span className="invisible absolute inset-0 flex items-center justify-center gap-1.5 bg-scrim text-xs font-medium text-bg group-hover:visible group-focus-visible:visible">
            <Upload className="size-3.5" />
            更换
          </span>
        </button>
        <div className="flex flex-col gap-1.5">
          <Button type="button" variant="secondary" size="sm" onClick={openPicker}>
            <Upload />
            上传图片
          </Button>
          <div>
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowProviderTab(!showProviderTab)}>
              使用第三方头像
            </Button>
          </div>
          <p className="text-2xs text-fg-subtle">≤ 8MB · JPG/PNG/WebP/GIF</p>
        </div>
      </div>

      <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={handleFile} />

      {errorMsg ? <p className="text-xs text-danger-fg">{errorMsg}</p> : null}

      {/* Third-party providers (gravatar / qq / github / url) */}
      {showProviderTab ? (
        <ProviderPicker
          endpoint={endpoint}
          onClose={() => setShowProviderTab(false)}
          onSubmitted={(spec) => {
            onSetProvider?.(spec);
            window.location.reload();
          }}
        />
      ) : null}

      {/* Crop dialog */}
      {pickedFile && previewUrl ? (
        <Dialog open onOpenChange={(o) => !o && closeCrop()}>
          <DialogContent size="md" onClose={closeCrop}>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-1.5">
                <Crop className="size-4" aria-hidden="true" />
                裁剪头像
              </DialogTitle>
            </DialogHeader>
            <CropPanel srcUrl={previewUrl} outputSize={outputSize} busy={busy} onCancel={closeCrop} onConfirm={handleCroppedBlob} />
            {errorMsg ? <p className="text-xs text-danger-fg">{errorMsg}</p> : null}
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

/** Crop interface: image + draggable square overlay; export as PNG. */
function CropPanel({
  srcUrl,
  outputSize,
  busy,
  onCancel,
  onConfirm,
}: {
  srcUrl: string;
  outputSize: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (blob: Blob) => void;
}) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [imgSize, setImgSize] = useState({ w: 0, h: 0 });
  const [frameW, setFrameW] = useState(540);
  const [crop, setCrop] = useState({ x: 0, y: 0, size: 0 });
  const dragRef = useRef<{
    mode: 'move' | 'resize' | null;
    sx: number;
    sy: number;
    cx: number;
    cy: number;
    cs: number;
  }>({ mode: null, sx: 0, sy: 0, cx: 0, cy: 0, cs: 0 });

  useEffect(() => {
    if (!imgRef.current || !loaded) return;
    const w = imgRef.current.naturalWidth;
    const h = imgRef.current.naturalHeight;
    setImgSize({ w, h });
    const sz = Math.min(w, h);
    setCrop({ x: (w - sz) / 2, y: (h - sz) / 2, size: sz });
  }, [loaded]);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      if (width > 0) setFrameW(width);
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [srcUrl]);

  // Display width is min(container, 540, natural width); convert between
  // display px and natural px when interacting with the crop box.
  const displayW = Math.min(frameW, 540, imgSize.w || frameW);
  const scale = imgSize.w ? displayW / imgSize.w : 1;
  const displayH = imgSize.h * scale;
  const dCrop = {
    x: crop.x * scale,
    y: crop.y * scale,
    size: crop.size * scale,
  };

  const onPointerDown = (e: React.PointerEvent, mode: 'move' | 'resize') => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { mode, sx: e.clientX, sy: e.clientY, cx: crop.x, cy: crop.y, cs: crop.size };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d.mode) return;
    const dx = (e.clientX - d.sx) / scale;
    const dy = (e.clientY - d.sy) / scale;
    if (d.mode === 'move') {
      const nx = Math.max(0, Math.min(imgSize.w - crop.size, d.cx + dx));
      const ny = Math.max(0, Math.min(imgSize.h - crop.size, d.cy + dy));
      setCrop({ ...crop, x: nx, y: ny });
    } else {
      // Square resize from top-left corner: keep bottom-right fixed
      const delta = Math.max(dx, dy);
      let ns = Math.max(32, d.cs - delta);
      ns = Math.min(ns, imgSize.w - d.cx, imgSize.h - d.cy);
      const nx = Math.max(0, d.cx + (d.cs - ns));
      const ny = Math.max(0, d.cy + (d.cs - ns));
      setCrop({ x: nx, y: ny, size: ns });
    }
  };
  const onPointerUp = () => {
    dragRef.current.mode = null;
  };

  const keyboardStep = (shiftKey: boolean) => Math.max(1, (shiftKey ? 40 : 10) / (scale || 1));

  const moveCrop = (dx: number, dy: number) => {
    setCrop((current) => {
      if (imgSize.w <= 0 || imgSize.h <= 0) return current;
      return {
        ...current,
        x: Math.max(0, Math.min(imgSize.w - current.size, current.x + dx)),
        y: Math.max(0, Math.min(imgSize.h - current.size, current.y + dy)),
      };
    });
  };

  const scaleCrop = (delta: number) => {
    setCrop((current) => {
      if (imgSize.w <= 0 || imgSize.h <= 0) return current;
      const maxSize = Math.min(imgSize.w, imgSize.h);
      const minSize = Math.min(32, maxSize);
      const nextSize = Math.max(minSize, Math.min(maxSize, current.size + delta));
      if (nextSize === current.size) return current;
      const centerX = current.x + current.size / 2;
      const centerY = current.y + current.size / 2;
      return {
        size: nextSize,
        x: Math.max(0, Math.min(imgSize.w - nextSize, centerX - nextSize / 2)),
        y: Math.max(0, Math.min(imgSize.h - nextSize, centerY - nextSize / 2)),
      };
    });
  };

  const onMoveKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = keyboardStep(event.shiftKey);
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      moveCrop(-step, 0);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      moveCrop(step, 0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveCrop(0, -step);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveCrop(0, step);
    }
  };

  const onResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = keyboardStep(event.shiftKey);
    const maxSize = Math.min(imgSize.w, imgSize.h);
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      scaleCrop(step);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      scaleCrop(-step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      scaleCrop(-maxSize);
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      scaleCrop(maxSize);
    }
  };

  const exportCrop = useCallback(() => {
    if (!imgRef.current) return;
    const canvas = document.createElement('canvas');
    canvas.width = outputSize;
    canvas.height = outputSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // ds-allow DS003: canvas 填充不能使用工具类，读不到 --surface 时才用白底回退
    ctx.fillStyle = readToken('--surface', '#ffffff');
    ctx.fillRect(0, 0, outputSize, outputSize);
    ctx.drawImage(imgRef.current, crop.x, crop.y, crop.size, crop.size, 0, 0, outputSize, outputSize);
    canvas.toBlob(
      (blob) => {
        if (blob) onConfirm(blob);
      },
      'image/png',
      0.92,
    );
  }, [crop, outputSize, onConfirm]);

  return (
    <div className="space-y-3">
      <div className="flex w-full justify-center">
        <div ref={frameRef} className="flex w-full max-w-xl justify-center">
          <div
            ref={containerRef}
            className="relative inline-block touch-none overflow-hidden rounded-md bg-surface-sunken"
            style={{ width: displayW, height: displayH || 200, maxWidth: '100%' }}
          >
          <img
            ref={imgRef}
            src={srcUrl}
            alt="待裁剪"
            className="block select-none pointer-events-none"
            style={{ width: displayW, height: displayH }}
            onLoad={() => setLoaded(true)}
            draggable={false}
          />
          {loaded ? (
            <div
              role="application"
              tabIndex={0}
              aria-label="移动裁剪区域"
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
              className="absolute cursor-move rounded-full ring-2 ring-surface outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              style={{
                left: dCrop.x,
                top: dCrop.y,
                width: dCrop.size,
                height: dCrop.size,
                boxShadow: '0 0 0 9999px var(--scrim)',
              }}
              onPointerDown={(e) => onPointerDown(e, 'move')}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onKeyDown={onMoveKeyDown}
            >
              <div
                role="slider"
                tabIndex={0}
                aria-label="缩放裁剪区域"
                aria-valuemin={Math.min(32, Math.min(imgSize.w, imgSize.h) || 32)}
                aria-valuemax={Math.round(Math.min(imgSize.w, imgSize.h) || 32)}
                aria-valuenow={Math.round(crop.size)}
                aria-valuetext={`${Math.round(crop.size)} 像素`}
                aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Home End"
                className="absolute -top-1.5 -left-1.5 size-3 cursor-nw-resize rounded-sm bg-surface shadow-sm ring-1 ring-line-strong outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onPointerDown(e, 'resize');
                }}
                onPointerMove={(e) => {
                  e.stopPropagation();
                  onPointerMove(e);
                }}
                onPointerUp={(e) => {
                  e.stopPropagation();
                  onPointerUp();
                }}
                onKeyDown={onResizeKeyDown}
              />
            </div>
          ) : null}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between text-2xs text-fg-subtle tabular">
        <span>
          原图 {imgSize.w}×{imgSize.h}
        </span>
        <span>
          裁剪 {Math.round(crop.size)}×{Math.round(crop.size)} → {outputSize}×{outputSize}
        </span>
      </div>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel}>
          取消
        </Button>
        <Button type="button" variant="primary" onClick={exportCrop} disabled={busy || !loaded}>
          {busy ? <Loader2 className="animate-spin" /> : <Upload />}
          {busy ? '上传中…' : '确认并上传'}
        </Button>
      </div>
    </div>
  );
}

function ProviderPicker({ endpoint, onClose, onSubmitted }: { endpoint: string; onClose: () => void; onSubmitted: (spec: string) => void }) {
  const [provider, setProvider] = useState<'gravatar' | 'qq' | 'github' | 'url'>('gravatar');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (!value.trim()) {
      setErr('值不能为空');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const form = new FormData();
      form.append('avatar', `${provider}:${value.trim()}`);
      const res = await fetchHydroResponse(endpoint, {
        method: 'POST',
        body: form,
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new Error(await readHydroResponseError(res, '头像保存失败'));
      }
      if (res.redirected) {
        throw new Error('保存请求发生重定向，头像未保存');
      }
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new Error('服务器未返回 JSON 确认，头像未保存');
      }
      const payload: unknown = await res.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('服务器返回无效确认，头像未保存');
      }
      const record = payload as Record<string, unknown>;
      if ('error' in record && record.error != null) {
        throw new Error('服务器返回错误，头像未保存');
      }
      const redirectUrl = typeof record.url === 'string' ? record.url.trim() : '';
      if (!redirectUrl) {
        throw new Error('服务器未返回确认地址，头像未保存');
      }
      if (
        redirectUrl.includes('/login') ||
        redirectUrl.includes('/domain/join') ||
        redirectUrl.includes('/client-required-notice')
      ) {
        throw new Error('登录状态或访问受限，头像未保存');
      }
      onSubmitted(`${provider}:${value.trim()}`);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full max-w-md flex-col gap-3 rounded-md bg-surface-sunken p-3">
      <p className="text-sm font-semibold text-fg">使用第三方头像</p>
      <MiniTabs
        aria-label="头像来源"
        size="sm"
        value={provider}
        onValueChange={setProvider}
        items={[
          { value: 'gravatar', label: 'gravatar' },
          { value: 'qq', label: 'qq' },
          { value: 'github', label: 'github' },
          { value: 'url', label: 'url' },
        ]}
      />
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={
          (
            {
              gravatar: '邮箱地址',
              qq: 'QQ 号',
              github: 'GitHub 用户名',
              url: 'https://...',
            } as const
          )[provider]
        }
      />
      {err ? <p className="text-xs text-danger-fg">{err}</p> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          取消
        </Button>
        <Button type="button" variant="soft" size="sm" onClick={() => void handleSubmit()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </Button>
      </div>
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────── */
/*  FileUploader — drop zone for multi-file uploads                    */
/* ────────────────────────────────────────────────────────────────── */

export interface FileUploaderProps {
  /** Endpoint that accepts a multipart POST */
  endpoint: string;
  /** Field name for each file (defaults to `file`) */
  fieldName?: string;
  /** Extra form fields that should accompany the upload */
  meta?: Record<string, string>;
  /** File size cap (default 64MB, null defers to the server) */
  maxFileSize?: number | null;
  /** Maximum number of files in one batch (null defers to the server) */
  maxFiles?: number | null;
  /** Maximum number of simultaneous XHR uploads (defaults to Uppy's 5) */
  uploadConcurrency?: number;
  /** Whether Uppy may retry failed requests automatically (default true) */
  retryOnFailure?: boolean;
  /** Allowed mime types (e.g. `['image/*']`) */
  accept?: string[];
  /** Called after each successful upload */
  onUploaded?: (filename: string, responseBody?: Record<string, unknown>) => void;
  onUploading?: (active: boolean) => void;
  /** Called after the whole batch is done */
  onBatchComplete?: () => void;
  className?: string;
}

interface Pending {
  id: string;
  name: string;
  size: number;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'failed';
  error?: string;
}

export function FileUploader({
  endpoint,
  fieldName = 'file',
  meta,
  maxFileSize = 64 * 1024 * 1024,
  maxFiles = 50,
  uploadConcurrency = 5,
  retryOnFailure = true,
  accept,
  onUploaded,
  onUploading,
  onBatchComplete,
  className,
}: FileUploaderProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [items, setItems] = useState<Pending[]>([]);
  const [preparingConfig, setPreparingConfig] = useState(false);
  const uploading = preparingConfig || items.some((item) => item.status === 'queued' || item.status === 'uploading');
  useEffect(() => { onUploading?.(uploading); }, [onUploading, uploading]);
  const [dragOver, setDragOver] = useState(false);
  const [ingestError, setIngestError] = useState('');

  const uppyRef = useRef<Uppy<Meta, UploadResponseBody> | null>(null);
  const batchRejectedRef = useRef(false);
  const onUploadedRef = useRef(onUploaded);
  const onBatchCompleteRef = useRef(onBatchComplete);
  onUploadedRef.current = onUploaded;
  onBatchCompleteRef.current = onBatchComplete;
  const acceptKey = accept?.join('\0') ?? '';
  const resolvedEndpoint = domainPath(endpoint);

  // Recreate when the destination changes. The course editor keeps one panel
  // and switches chapters; a frozen endpoint would keep posting to the first chapter.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const uppy = new Uppy<Meta, UploadResponseBody>({
      autoProceed: false,
      locale: UPPY_LOCALE,
      restrictions: {
        maxFileSize,
        maxNumberOfFiles: maxFiles,
        allowedFileTypes: acceptKey ? acceptKey.split('\0') : undefined,
      },
    }).use(XHRUpload, {
      endpoint: resolvedEndpoint,
      fieldName,
      method: 'POST',
      limit: uploadConcurrency,
      shouldRetry: retryOnFailure ? undefined : () => false,
      formData: true,
      withCredentials: true,
      headers: { Accept: 'application/json' },
      allowedMetaFields: false,
      getResponseData: parseHydroUploadResponse,
      onAfterResponse: assertHydroUploadResponse,
    });
    let alive = true;
    uppy.on('file-added', (file) => {
      if (!alive) return;
      setItems((prev) => [
        ...prev.filter((item) => item.id !== file.id),
        {
          id: file.id,
          name: file.name || 'file',
          size: file.size || 0,
          progress: 0,
          status: 'queued',
        },
      ]);
    });
    uppy.on('upload-progress', (file, progress) => {
      if (!alive) return;
      setItems((prev) =>
        prev.map((it) =>
          it.id === file?.id
            ? { ...it, status: 'uploading', progress: Math.round((progress.bytesUploaded / Math.max(1, progress.bytesTotal || 1)) * 100) }
            : it,
        ),
      );
    });
    uppy.on('upload-success', (file, response) => {
      if (!alive) return;
      setItems((prev) => prev.map((it) => (it.id === file?.id ? { ...it, status: 'done', progress: 100 } : it)));
      if (file?.name) onUploadedRef.current?.(file.name, response?.body);
    });
    uppy.on('upload-error', (file, error) => {
      if (!alive) return;
      const message = uploadErrorMessage(error);
      if (!file) {
        setIngestError(message);
        return;
      }
      setItems((prev) => prev.map((it) => (it.id === file.id ? { ...it, status: 'failed', error: message } : it)));
    });
    uppy.on('complete', (result) => {
      if (!alive) return;
      const hadRejected = batchRejectedRef.current;
      batchRejectedRef.current = false;
      const successfulCount = result.successful?.length ?? 0;
      if (successfulCount > 0 && !result.failed?.length && !hadRejected) {
        onBatchCompleteRef.current?.();
        return;
      }
      if (!retryOnFailure && result.failed?.length) {
        for (const file of result.failed) uppy.removeFile(file.id);
      }
    });
    uppyRef.current = uppy;
    return () => {
      alive = false;
      batchRejectedRef.current = false;
      uppy.cancelAll();
      uppy.destroy();
      if (uppyRef.current === uppy) uppyRef.current = null;
      setPreparingConfig(false);
      setItems([]);
    };
  }, [acceptKey, fieldName, maxFileSize, maxFiles, resolvedEndpoint, retryOnFailure, uploadConcurrency]);

  const ingest = useCallback(
    async (files: FileList | File[]) => {
      const uppy = uppyRef.current;
      if (!uppy || preparingConfig) return;
      setIngestError('');
      batchRejectedRef.current = false;
      let addedCount = 0;
      const rejectedMessages: string[] = [];
      for (const file of Array.from(files)) {
        let f = file;
        if (meta?.type === 'testdata' && isConfigYamlFilename(file.name)) {
          setPreparingConfig(true);
          try {
            const { prepareJudgeConfigFile } = await import('@/lib/judge-config');
            f = await prepareJudgeConfigFile(file);
          } catch (error) {
            if (uppyRef.current !== uppy) return;
            batchRejectedRef.current = true;
            console.error('Problem config rejected before upload', { filename: file.name, error });
            rejectedMessages.push(`${file.name} ${error instanceof Error ? error.message : '评测配置读取失败'}`);
            continue;
          } finally {
            if (uppyRef.current === uppy) setPreparingConfig(false);
          }
          if (uppyRef.current !== uppy) return;
        }
        try {
          const id = uppy.addFile({
            name: f.name,
            type: f.type,
            data: f,
            meta: {
              operation: 'upload_file',
              filename: f.name,
            },
          });
          // Uppy reserves meta.type for the file MIME and rewrites it during
          // addFile(). Hydro also needs a POST field named "type", so apply
          // caller metadata after addFile() and before upload starts.
          uppy.setFileMeta(id, {
            operation: 'upload_file',
            filename: f.name,
            ...(meta || {}),
          });
          uppy.setFileState(id, {
            xhrUpload: {
              ...(uppy.getFile(id).xhrUpload || {}),
              allowedMetaFields: fileUploaderAllowedMetaFields(meta),
            } as XhrUploadOpts<Meta, UploadResponseBody>,
          });
          addedCount += 1;
        } catch (error) {
          batchRejectedRef.current = true;
          console.error('File rejected before upload', { filename: f.name, error });
          const message = uploadErrorMessage(error, `${f.name} 无法加入上传队列`);
          if (!rejectedMessages.includes(message)) rejectedMessages.push(message);
        }
      }
      if (rejectedMessages.length > 0) {
        const combined = rejectedMessages.join('；');
        setIngestError(combined);
      }
      if (addedCount === 0) return;
      void uppy.upload().catch((error) => {
        console.error('File upload batch failed', error);
        setIngestError(uploadErrorMessage(error, '上传批次失败'));
      });
    },
    [meta, preparingConfig],
  );

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) void ingest(e.dataTransfer.files);
  };

  return (
    <div className={cn('space-y-2', className)}>
      {/* ds-allow DS005: 拖放区要整宽虚线并同时接收 dragover、drop 与点击，Button 禁止用 className 改高度、内边距和边框 */}
      <button
        type="button"
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        disabled={preparingConfig}
        onClick={() => fileInputRef.current?.click()}
        className={cn(
          'flex w-full cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md border border-dashed border-line',
          'bg-surface-sunken px-4 py-6 text-xs text-fg-subtle',
          'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          dragOver && 'border-brand bg-brand-soft text-fg',
        )}
      >
        <Upload className="size-4" />
        <span>拖拽文件到此处，或点击选择</span>
        <span className="text-2xs">
          {maxFileSize === null && maxFiles === null
            ? '文件大小与数量以服务器限制为准'
            : [maxFileSize === null ? null : `最大 ${Math.round(maxFileSize / (1024 * 1024))}MB`, maxFiles === null ? null : `最多 ${maxFiles} 个`]
                .filter(Boolean)
                .join(' · ')}
        </span>
      </button>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={accept?.join(',')}
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) void ingest(e.target.files);
          e.target.value = '';
        }}
      />

      {ingestError ? (
        <p role="alert" className="text-xs text-danger-fg">
          {ingestError}
        </p>
      ) : null}

      {items.length ? (
        <ul aria-label="上传进度" className="flex flex-col gap-1">
          {items.map((it) => (
            <li key={it.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-line bg-surface px-2 py-1.5 text-xs text-fg">
              <span className="min-w-0 flex-1 truncate font-mono">{it.name}</span>
              <Badge tone="neutral" variant="outline" size="sm">
                {Math.round(it.size / 1024)} KB
              </Badge>
              {it.status === 'done' ? (
                <Badge tone="success" variant="soft" size="sm">
                  已上传
                </Badge>
              ) : it.status === 'failed' ? (
                <span role="alert" className="max-w-60 text-right text-danger-fg">
                  {it.error || '上传失败'}
                </span>
              ) : (
                <div
                  role="progressbar"
                  aria-label={`${it.name} 上传进度`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={it.progress}
                  className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-active"
                >
                  <div className="h-full bg-brand" style={{ width: `${it.progress}%` }} />
                </div>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="移除"
                title="移除"
                onClick={() => {
                  uppyRef.current?.removeFile(it.id);
                  setItems((prev) => prev.filter((x) => x.id !== it.id));
                }}
              >
                <X />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
