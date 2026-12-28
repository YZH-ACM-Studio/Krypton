import { expect } from 'vitest';

export function readUploadedFile(form: FormData, filename: string) {
  expect(form.get('filename')).toBe(filename);
  const file = form.get('file');
  if (!(file instanceof File)) throw new Error('缺少上传文件');
  expect(file.name).toBe(filename);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(file);
  });
}
