import { SET_CONFIG_TEXT, SET_CREATE_TEXT, SET_LIFECYCLE_TEXT } from '@hydrooj/common';
import { LocalizedErrorText, localizedErrorText, ValidationError } from '../error';

function validationError(field: string, message: LocalizedErrorText) {
    return new ValidationError(field, null, message);
}

/** Use the canonical text from the set message tables as the translation key. */
export function setValidationError(field: string, message: string) {
    return validationError(field, new LocalizedErrorText([message], []));
}

const setMessages: Readonly<Record<string, { zh: string }>> = {
    ...SET_CONFIG_TEXT,
    ...SET_CREATE_TEXT,
    ...SET_LIFECYCLE_TEXT,
};

export function rejectSetConfigError(field: string, error: unknown): never {
    if (!(error instanceof TypeError)) throw error;
    if (error.message === 'set_config_revision_conflict') {
        throw validationError(field, localizedErrorText`设置已经更新，请刷新后再保存。`);
    }
    if (error.message === 'set_structure_locked') {
        throw validationError(field, localizedErrorText`已经有人开始作答，不能再改计分方式或抽题。`);
    }
    const message = setMessages[error.message]?.zh;
    if (!message) throw error;
    throw setValidationError(field, message);
}
