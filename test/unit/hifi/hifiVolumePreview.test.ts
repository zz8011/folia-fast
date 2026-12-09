import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/sourceText';

// test/unit/hifi/hifiVolumePreview.test.ts
// The volume a slider previews while it is dragged reaches mpv on the HiFi route with software volume
// on: App's handlePreviewVolume hands it to hifiEngine.configure through selectHifiEngineConfig (the
// engine skips a config it already has). Without it the drag was silent on HiFi, and only the release
// changed the level. Read from source: App cannot be mounted in a unit test. The callback lives in
// src/components/app/hifi/useVolumePreview.ts and App.tsx builds it by calling that hook, so the
// callback is read from the hook's file and App.tsx only for that call.

const hook = fs.readFileSync(path.resolve(__dirname, '../../../src/components/app/hifi/useVolumePreview.ts'), 'utf8');
const start = hook.indexOf('const handlePreviewVolume = useCallback(');
const preview = hook.slice(start, hook.indexOf('\n    }, [', start) + 40);

describe('App handlePreviewVolume on the HiFi route', () => {
    it('is found', () => {
        expect(start).toBeGreaterThan(-1);
    });

    it('configures mpv with the previewed volume and the mute, only with software volume on the HiFi route', () => {
        expect(preview).toMatch(/const hifiSettings = useHifiSettingsStore\.getState\(\);/);
        expect(preview).toMatch(/if \(isHifiRoute\(\) && hifiSettings\.softwareVolume\) \{/);
        expect(preview).toMatch(/hifiEngine\.configure\(selectHifiEngineConfig\(hifiSettings, nextVolume, isMuted\)\)/);
        // The Web engine's gain still follows the drag.
        expect(preview).toMatch(/syncOutputGain\(nextVolume, 0\.015\);/);
    });

    it('reads the mute it was built with', () => {
        expect(preview).toMatch(/\}, \[isMuted, syncOutputGain\]\);/);
    });

    it('imports what it calls', () => {
        // The same two modules, reached from the hook's own directory.
        expect(hook).toMatch(/import \{ hifiEngine \} from '\.\.\/\.\.\/\.\.\/services\/hifi\/hifiEngine';/);
        expect(hook).toMatch(/import \{ selectHifiEngineConfig, useHifiSettingsStore \} from '\.\.\/\.\.\/\.\.\/stores\/useHifiSettingsStore';/);
    });
});

describe('App wires the volume preview through the hook', () => {
    const app = readSource('src/App.tsx');

    it('imports the hook and takes both callbacks from it, handing it the playback refs and the mute', () => {
        expect(app).toMatch(/import \{ useVolumePreview \} from '\.\/components\/app\/hifi\/useVolumePreview';/);
        expect(app).toMatch(/const \{ syncOutputGain, handlePreviewVolume \} = useVolumePreview\(\{/);
        expect(app).toMatch(/useVolumePreview\(\{\s*audioRef,\s*audioContextRef,\s*gainNodeRef,\s*volumePreviewFrameRef,\s*pendingVolumePreviewRef,\s*isMuted,\s*\}\);/);
    });

    it('builds neither callback itself any more, so the body read above is the only one', () => {
        expect(app).not.toMatch(/const handlePreviewVolume = useCallback\(/);
        expect(app).not.toMatch(/const syncOutputGain = useCallback\(/);
        expect(app).not.toMatch(/hifiEngine\.configure\(/);
    });
});
