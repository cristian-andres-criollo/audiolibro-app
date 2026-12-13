import { Capacitor } from '@capacitor/core';
import type { Engine } from './engine';

export async function createEngine(): Promise<Engine> {
  const engine: Engine = Capacitor.isNativePlatform()
    ? new (await import('./native')).NativeEngine()
    : new (await import('./web')).WebEngine();
  await engine.init();
  return engine;
}
