import { confirmDiscardIfDirty, hasUnsavedChanges, registerDirtyGuard, resolveDirtyPrompt, useUi } from './ui';

describe('dirty navigation guard', () => {
  afterEach(() => {
    resolveDirtyPrompt(false);
  });

  it('tracks registered dirty guards and proceeds immediately when clean', () => {
    let dirty = false;
    const off = registerDirtyGuard({ id: 'test-clean', isDirty: () => dirty, label: 'Settings' });
    expect(hasUnsavedChanges()).toBe(false);

    const onProceed = vi.fn();
    confirmDiscardIfDirty(onProceed);
    expect(onProceed).toHaveBeenCalledTimes(1);
    expect(useUi.getState().dirtyPrompt.open).toBe(false);

    dirty = true;
    expect(hasUnsavedChanges()).toBe(true);
    off();
    expect(hasUnsavedChanges()).toBe(false);
  });

  it('opens dirtyPrompt when dirty and resolves proceed or cancel cleanly', () => {
    const off = registerDirtyGuard({ id: 'test-dirty', isDirty: () => true, label: 'Alert rules' });
    const proceed = vi.fn();
    const cancel = vi.fn();

    confirmDiscardIfDirty(proceed, cancel);
    expect(proceed).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(useUi.getState().dirtyPrompt).toMatchObject({ open: true, label: 'Alert rules' });

    resolveDirtyPrompt(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(proceed).not.toHaveBeenCalled();
    expect(useUi.getState().dirtyPrompt.open).toBe(false);

    confirmDiscardIfDirty(proceed, cancel);
    resolveDirtyPrompt(true);
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(useUi.getState().dirtyPrompt.open).toBe(false);

    off();
  });

  it('prevents beforeunload only while a guard reports unsaved changes', () => {
    let dirty = false;
    const off = registerDirtyGuard({ id: 'test-unload', isDirty: () => dirty });

    const cleanEv = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanEv);
    expect(cleanEv.defaultPrevented).toBe(false);

    dirty = true;
    const dirtyEv = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyEv);
    expect(dirtyEv.defaultPrevented).toBe(true);

    off();
    const afterOffEv = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterOffEv);
    expect(afterOffEv.defaultPrevented).toBe(false);
  });
});
