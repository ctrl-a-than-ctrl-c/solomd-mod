<script setup lang="ts">
/**
 * Compact floating Text-to-Speech control bar shown while reading aloud
 * (Android native TTS or desktop/web speechSynthesis fallback).
 */
import { computed, onBeforeUnmount, onMounted } from 'vue';
import Icon from './Icons.vue';
import { useTts } from '../composables/useTts';
import { formatTtsRate } from '../lib/tts-clean';
import { useI18n } from '../i18n';

const tts = useTts();
const { t } = useI18n();

const rateLabel = computed(() => formatTtsRate(tts.rate.value));
const progressPct = computed(() => `${Math.round(tts.progress.value * 100)}%`);
const chunkCounter = computed(() => {
  if (tts.totalChunks.value <= 0) return '';
  const current = Math.min(tts.totalChunks.value, tts.currentIndex.value + 1);
  return `${current} / ${tts.totalChunks.value}`;
});
const isError = computed(() => tts.status.value === 'error');
const subtitle = computed(() => {
  if (isError.value) return tts.error.value || t('tts.error');
  const parts: string[] = [];
  if (tts.selectionOnly.value) parts.push(t('tts.selection'));
  if (chunkCounter.value) parts.push(chunkCounter.value);
  return parts.join(' · ');
});

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
  if (e.key !== 'Escape' || !tts.isActive.value) return;
  // Don't hijack Escape when a modal, menu, palette, or Reading Mode is handling it.
  const target = e.target as Element | null;
  const focusInPlayer = !!target?.closest?.('[data-tts-player]');
  if (
    !focusInPlayer &&
    document.querySelector('[role="dialog"], [role="menu"], .modal, .dropdown__menu, .palette, [data-reading-view]')
  ) {
    return;
  }
  void tts.stop();
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Transition name="tts-bar-slide">
    <div
      v-if="tts.isActive.value"
      class="tts-bar"
      :class="{ 'tts-bar--error': isError }"
      role="region"
      :aria-label="t('tts.readAloud')"
      data-tts-player
    >
      <div v-if="!isError" class="tts-bar__progress" :style="{ width: progressPct }" aria-hidden="true" />

      <button
        type="button"
        class="tts-bar__btn tts-bar__btn--primary"
        :title="tts.isPlaying.value ? t('tts.pause') : t('tts.resume')"
        :aria-label="tts.isPlaying.value ? t('tts.pause') : t('tts.resume')"
        :disabled="isError"
        @click="tts.isPlaying.value ? tts.pause() : tts.resume()"
      >
        <Icon :name="tts.isPlaying.value ? 'pause' : 'play'" :size="18" />
      </button>

      <div class="tts-bar__meta">
        <div class="tts-bar__title">
          <Icon name="volume" :size="14" class="tts-bar__vol" />
          <span>{{ tts.sourceTitle.value || t('tts.readAloud') }}</span>
        </div>
        <div v-if="subtitle" class="tts-bar__sub">{{ subtitle }}</div>
      </div>

      <button
        v-if="!isError"
        type="button"
        class="tts-bar__rate"
        :title="t('tts.speed')"
        :aria-label="`${t('tts.speed')}: ${rateLabel}`"
        @click="tts.cycleRate()"
      >
        {{ rateLabel }}
      </button>

      <button
        type="button"
        class="tts-bar__btn tts-bar__btn--stop"
        :title="t('tts.stop')"
        :aria-label="t('tts.stop')"
        @click="tts.stop()"
      >
        <Icon name="stop-square" :size="15" />
      </button>
    </div>
  </Transition>
</template>

<style scoped>
.tts-bar {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(14px + max(env(safe-area-inset-bottom, 0px), var(--android-safe-bottom, 0px), var(--kb-covered-bottom, 0px)));
  z-index: 1200;
  display: flex;
  align-items: center;
  gap: 10px;
  width: min(440px, calc(100vw - 24px));
  padding: 8px 10px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--bg-elev, var(--bg)) 94%, transparent);
  -webkit-backdrop-filter: blur(18px);
  backdrop-filter: blur(18px);
  border: 1px solid var(--border);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22);
  color: var(--text);
  overflow: hidden;
}

.tts-bar--error {
  border-color: var(--danger, #e5484d);
}

.tts-bar__progress {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2.5px;
  background: var(--accent);
  transition: width 0.25s ease;
  pointer-events: none;
}

.tts-bar__btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text);
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background 0.15s, color 0.15s, transform 0.12s;
}

.tts-bar__btn:active {
  transform: scale(0.94);
}

.tts-bar__btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.tts-bar__btn--primary {
  background: var(--accent);
  color: #fff;
}

.tts-bar__btn--primary:hover:not(:disabled) {
  filter: brightness(1.06);
}

.tts-bar__btn--stop {
  width: 34px;
  height: 34px;
  color: var(--text-muted, var(--text-3));
  border-color: color-mix(in srgb, var(--border) 80%, transparent);
}

.tts-bar__btn--stop:hover {
  color: var(--danger, #e5484d);
  background: color-mix(in srgb, var(--danger, #e5484d) 12%, transparent);
}

.tts-bar__meta {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.tts-bar__title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tts-bar__title > span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.tts-bar__vol {
  flex: none;
  color: var(--accent-text, var(--accent));
}

.tts-bar__sub {
  font-size: 11px;
  color: var(--text-muted, var(--text-3));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tts-bar--error .tts-bar__sub {
  color: var(--danger, #e5484d);
}

.tts-bar__rate {
  flex: none;
  min-width: 48px;
  height: 32px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--fill-1, transparent);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background 0.15s, border-color 0.15s;
}

.tts-bar__rate:hover {
  background: var(--bg-hover, var(--fill-2));
  border-color: var(--accent);
}

.tts-bar-slide-enter-active,
.tts-bar-slide-leave-active {
  transition: opacity 0.18s ease, transform 0.2s ease;
}

.tts-bar-slide-enter-from,
.tts-bar-slide-leave-to {
  opacity: 0;
  transform: translate(-50%, 16px);
}
</style>
