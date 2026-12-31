import type { DownloadTask, DownloadOptions } from '~/types';
import { parseM3U8, isMasterPlaylist, parseMasterPlaylist } from '~/utils/m3u8-parser';
import { decryptAES128 } from '~/utils/crypto';
import { fetchCoverBlob, saveImageBlob } from '~/utils/cover';
import { createDirectoryWriter, writeBlobToDirectory } from '~/utils/stream-save';
import type { StreamWriter } from '~/utils/stream-save';
import { TsToMp4Transmuxer } from '~/utils/ts-to-mp4';
import { triggerRef } from 'vue';

/** 已被用户取消的任务 id（下载循环据此立即退出） */
const cancelledTaskIds = new Set<string>();
/** 已暂停的任务 id（派发循环据此停止派发新分片） */
const pausedTaskIds = new Set<string>();
/** 每个任务的取消控制器：取消时用于立即中止在途请求 */
const taskAbortControllers = new Map<string, AbortController>();
/** 正在写入的文件句柄，取消时用于中止并删除半成品 */
const activeWriters = new Map<string, StreamWriter>();

export function useDownloader() {
  const { t } = useI18n();
  const tasks = ref<DownloadTask[]>([]);
  const currentTask = ref<DownloadTask | null>(null);
  const isDownloading = ref(false);

  const { fetchM3U8, fetchSegment, fetchKey, isTampermonkeyAvailable } = useTampermonkey();

  async function createTask(options: DownloadOptions): Promise<DownloadTask> {
    const task: DownloadTask = {
      id: generateId(),
      url: options.url,
      title: options.filename || '未命名视频',
      status: 'pending',
      progress: 0,
      segments: {
        total: 0,
        downloaded: 0,
        failed: [],
        startIndex: options.startSegmentIndex,
      },
      speed: 0,
      eta: 0,
      coverUrl: options.coverUrl,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    tasks.value.push(task);
    triggerRef(tasks);
    return task;
  }

  /** 强制刷新 task 数组以触发 Vue 响应式更新 */
  function refresh() {
    triggerRef(tasks);
    if (currentTask.value) triggerRef(currentTask);
  }

  async function startDownload(task: DownloadTask, options: DownloadOptions) {
    // 取消控制器贯穿整个任务（解析阶段也能被取消中止）
    const controller = new AbortController();
    taskAbortControllers.set(task.id, controller);

    try {
      task.status = 'parsing';
      currentTask.value = task;
      isDownloading.value = true;
      refresh();

      // 获取 M3U8 内容
      const m3u8Content = await fetchM3U8(task.url, undefined, controller.signal);
      
      // 检查是否是主播放列表
      if (isMasterPlaylist(m3u8Content)) {
        const variants = parseMasterPlaylist(m3u8Content, task.url);
        if (variants.length === 0) {
          throw new Error('No variants found in master playlist');
        }
        // 选择最高质量的变体
        const bestVariant = variants.reduce((best, current) => 
          (current.bandwidth || 0) > (best.bandwidth || 0) ? current : best
        );
        task.url = bestVariant.url;
        // 主播放列表声明了 RESOLUTION 才追加到标题，避免出现 "xxx_unknown"
        if (bestVariant.resolution) {
          task.title = `${task.title}_${bestVariant.resolution}`;
        }
        
        // 重新获取媒体播放列表
        const mediaContent = await fetchM3U8(task.url, undefined, controller.signal);
        await downloadPlaylist(task, mediaContent, options, controller.signal);
      } else {
        await downloadPlaylist(task, m3u8Content, options, controller.signal);
      }
    } catch (error) {
      // 用户主动取消不算错误，避免把已移除的任务又标成 error
      if (controller.signal.aborted) {
        console.log(`[M3U8] 任务已取消: ${task.id}`);
      } else {
        task.status = 'error';
        task.error = error instanceof Error ? error.message : 'Unknown error';
        console.error('Download error:', error);
      }
    } finally {
      taskAbortControllers.delete(task.id);
      pausedTaskIds.delete(task.id);
      isDownloading.value = false;
      currentTask.value = null;
    }
  }

  async function downloadPlaylist(
    task: DownloadTask,
    content: string,
    options: DownloadOptions,
    signal: AbortSignal,
  ) {
    // 解析阶段就被删除的任务，直接退出，不创建任何文件
    if (cancelledTaskIds.has(task.id)) {
      cancelledTaskIds.delete(task.id);
      return;
    }

    const playlist = parseM3U8(content, task.url);
    const segments = playlist.segments.slice(options.startSegmentIndex);

    task.segments.total = segments.length;
    task.segments.downloaded = 0;
    task.status = 'downloading';
    refresh();

    // 统一文件名（视频与封面共用）
    const timestamp = localTimestamp();
    const fileBase = `${sanitizeFilename(options.filename || task.title || 'video')}_${timestamp}`;

    // ========== 先下载 fMP4 初始化片段 ==========
    let initSegmentData: ArrayBuffer | null = null;
    if (playlist.initSegment) {
      console.log(`[M3U8] 下载 fMP4 init segment: ${playlist.initSegment}`);
      initSegmentData = await fetchSegment(playlist.initSegment, signal);
      const bytes = new Uint8Array(initSegmentData);
      const ftyp = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
      console.log(`[M3U8] init segment: ${initSegmentData.byteLength} bytes, type=${ftyp} (应为 ftyp)`);
    }

    // 预加载所有 key（去重 + 有限并发）
    // 原实现是串行 await：若每片一个独立 key URI（常见于带 token 的 CDN），
    // 1000 片就要串行发 1000 次请求，下载开始前先卡几十秒、进度条纹丝不动。
    const keyCache = new Map<string, ArrayBuffer>();
    const keyUris = [...new Set(
      segments.map(s => s.encryption?.uri).filter((u): u is string => !!u)
    )];
    if (keyUris.length > 0) {
      console.log(`[M3U8] 预加载 ${keyUris.length} 个密钥...`);
      const KEY_CONCURRENCY = 6;
      let keyCursor = 0;
      const keyWorker = async () => {
        while (keyCursor < keyUris.length) {
          const uri = keyUris[keyCursor++]!;
          try {
            keyCache.set(uri, await fetchKey(uri, signal));
          } catch (e) {
            console.error(`[M3U8] 加载密钥失败 ${uri}:`, e);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(KEY_CONCURRENCY, keyUris.length) }, keyWorker)
      );
    }

    // ========== 保存方式：流式写盘 / 内存合并 ==========
    const dir = options.directoryHandle;
    if (dir) task.dirName = dir.name;
    let streamMode = !!dir;
    let writer: StreamWriter | null = null;

    // 流式模式只缓存"已下载但尚未按序写盘"的分片，内存占用有上限
    const pending = new Map<number, ArrayBuffer>();
    const collected: (ArrayBuffer | null)[] = new Array(segments.length).fill(null);
    let nextWrite = 0;
    // 源站确实缺片时允许少量缺失：缺失数 ≤ max(3, 总片数 0.5%) 则跳过缺口继续产出
    const skipBudget = Math.max(3, Math.ceil(segments.length * 0.005));
    const skippedIndexes: number[] = [];
    task.segments.skipped = skippedIndexes;

    // TS → MP4 无损转封装（fMP4 源本身即 MP4，会自动跳过）
    const wantMp4 = options.convertToMp4 === true;
    // m3u8 EXTINF 之和 = 精确总时长。mux.js 写出的 init segment 中 mvhd/tkhd/mdhd
    // duration 恒为 0xFFFFFFFF（≈13 小时），导致文件管理器时长错误、进度条异常，
    // 这里传入真实时长供转封装器补写
    const mp4DurationSeconds = wantMp4
      ? segments.reduce((sum, s) => sum + (s.duration > 0 ? s.duration : 0), 0)
      : 0;
    let transmuxer: TsToMp4Transmuxer | null = null;
    // 流式推迟 flush：每连续 push 2 片 TS 后 flush 一次
    // 这样 flush 产出里，上一片末帧被当前片首帧 PTS 校正，duration 精确
    // 当前片末帧仍用 mux.js 分片内平均 duration 估算（偏差 < 1ms/片，累积可忽略）
    let consecutiveTsPushes = 0;

    // 有 init segment 时格式已知，可立即创建目标文件
    if (streamMode && dir && initSegmentData) {
      const { ext } = detectFormat(playlist.initSegment || '', initSegmentData);
      try {
        writer = await createDirectoryWriter(dir, fileBase, ext);
        activeWriters.set(task.id, writer);
        await writer.write(initSegmentData);
        console.log(`[M3U8] 流式写入开始: ${writer.filename}`);
      } catch (error) {
        console.error('[M3U8] 创建目标文件失败，回退内存合并:', error);
        streamMode = false;
      }
    }

    const concurrency = Math.max(1, options.maxConcurrentSegments);
    // 限制"领先写盘位置"的分片数量，避免乱序下载导致内存堆积
    const maxBuffered = Math.max(concurrency * 2, 16);
    const queue = segments.map((seg, idx) => ({ seg, idx }));
    const inProgress = new Set<Promise<void>>();

    // 失败分片重试波：每轮将失败分片按序重新入队（流式模式下 flush 在缺口处等待，
    // 不会错位写入），全部波次耗尽后仍有失败 → 整任务判失败，不产出残缺文件
    const MAX_RETRY_WAVES = 3;
    let pendingWaveRetries: number[] = [];
    // 每个分片的重试轮次独立计数：避免某个分片早期耗尽轮次后，
    // 导致后续只是偶发失败的分片被直接跳过（产生本可避免的缺口）
    const retryCounts = new Map<number, number>();

    const commit = (idx: number, data: ArrayBuffer) => {
      if (streamMode) pending.set(idx, data);
      else collected[idx] = data;
    };

    // 进度按「已处理分片数」计算：失败/跳过的分片也算处理完，否则进度永远到不了 100%
    const updateProgress = () => {
      const processed =
        task.segments.downloaded +
        task.segments.failed.length +
        (task.segments.skipped?.length ?? 0);
      task.progress = Math.round((processed / Math.max(1, task.segments.total)) * 100);
      task.updatedAt = Date.now();
    };

    // 进度刷新节流：高并发 × 数百分片时，逐片 triggerRef 会造成频繁整块重渲染
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let lastRefreshAt = 0;
    const REFRESH_INTERVAL = 500;
    function throttledRefresh() {
      const wait = REFRESH_INTERVAL - (Date.now() - lastRefreshAt);
      if (wait <= 0) {
        lastRefreshAt = Date.now();
        refresh();
      } else if (!refreshTimer) {
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          lastRefreshAt = Date.now();
          refresh();
        }, wait);
      }
    }

    /**
     * 按序写盘。
     *
     * 非转封装路径的关键优化（解决流式下载卡死）：
     * Chromium 的 FileSystemWritableFileStream.write() 虽然返回 Promise，
     * 但底层在主线程做同步 IO 提交，单片阻塞 30~200ms。
     * 原代码 while 循环里每片都 await writer.write()，连续 6 片 = 300~1200ms
     * 主线程被占死，UI 渲染调度不出来。
     *
     * 改法：非转封装路径里，单片 write 不 await，推入 writePromises 数组，
     * 循环结束后统一 await Promise.allSettled。
     * Chromium 内部队列保证连续 write 的顺序不乱序（WritableStream 规范），
     * 这样 flush 循环期间主线程零阻塞，所有 IO 调用已经投递出去后才统一等待。
     *
     * 转封装路径保持原串行逻辑：pushOnly() + flush() 是跨片同步操作，
     * consecutiveTsPushes 累积依赖不能拆，暂不优化。
     */
    const flush = async () => {
      if (!streamMode || !dir) return;

      const writePromises: Promise<void>[] = [];
      // 写盘 Promise 攒到一定数量就排空一次，避免未 await 的写入在内存里无限堆积
      const MAX_WRITE_BATCH = 8;
      const drainWrites = async (): Promise<void> => {
        if (writePromises.length === 0) return;
        const batch = writePromises.splice(0, writePromises.length);
        const results = await Promise.allSettled(batch);
        for (const r of results) {
          if (r.status === 'rejected') {
            throw r.reason instanceof Error ? r.reason : new Error(String(r.reason));
          }
        }
      };
      // detectFormat 缓存：单次 flush 内只跑一次，同一条 m3u8 分片格式固定
      let cachedSegExt: string | null = null;

      // 注意：被判为缺失跳过的分片不在 pending 里，必须在这里直接越过去，
      // 否则写盘位置会永久停在该下标（后续分片全部堵在 pending 里，下载看似卡死）
      while (pending.has(nextWrite) || skippedIndexes.includes(nextWrite)) {
        if (!pending.has(nextWrite)) {
          nextWrite++;
          continue;
        }
        const data = pending.get(nextWrite)!;
        pending.delete(nextWrite);

        // 缓存 ext：首次跑 detectFormat，之后同 flush 内全复用
        let isTs: boolean;
        if (cachedSegExt === null) {
          cachedSegExt = detectFormat(segments[nextWrite]?.url || '', data).ext;
          isTs = cachedSegExt === 'ts';
        } else {
          isTs = cachedSegExt === 'ts';
        }

        const doRemux = wantMp4 && isTs && data.byteLength > 0;

        if (doRemux) {
          // ===== 转封装分支：保持串行（跨片 consecutiveTsPushes 依赖不可拆）=====
          transmuxer ??= new TsToMp4Transmuxer(mp4DurationSeconds || undefined);
          transmuxer.pushOnly(data);
          consecutiveTsPushes++;

          if (consecutiveTsPushes >= 2) {
            const chunks = transmuxer.flush();
            if (chunks.length === 0) {
              throw new Error('TS 转封装失败：源编码可能不兼容 MP4 容器，请关闭"转为 MP4"后重试');
            }
            if (!writer) {
              writer = await createDirectoryWriter(dir, fileBase, 'mp4');
              activeWriters.set(task.id, writer);
              console.log(`[M3U8] 流式转封装写入开始: ${writer.filename}`);
            }
            for (const c of chunks) {
              if (c.byteLength > 0) await writer.write(c);
            }
            consecutiveTsPushes = 0;
          }
        } else {
          // ===== 非转封装分支：单片 write 不 await，批量收集后统一等 =====
          // 先 flush 之前缓冲的 TS 转封装数据（如果有，比如 wantMp4=true 但源是 fMP4 的混合场景）
          if (transmuxer && consecutiveTsPushes > 0) {
            const chunks = transmuxer.flush();
            if (!writer) writer = await createDirectoryWriter(dir, fileBase, 'mp4');
            for (const c of chunks) {
              if (c.byteLength > 0) await writer.write(c);
            }
            consecutiveTsPushes = 0;
            transmuxer = null; // 切分支后不再转封装
          }

          // fMP4 源 / 未开启转封装：批量收集 write Promise
          if (!writer && data.byteLength > 0) {
            const ext = cachedSegExt ?? detectFormat(segments[nextWrite]?.url || '', data).ext;
            try {
              writer = await createDirectoryWriter(dir, fileBase, ext);
              activeWriters.set(task.id, writer);
              console.log(`[M3U8] 流式写入开始: ${writer.filename}`);
            } catch (error) {
              console.error('[M3U8] 创建目标文件失败，回退内存合并:', error);
              streamMode = false;
              pending.forEach((buf, i) => { collected[i] = buf; });
              pending.clear();
              return;
            }
          }

          if (writer && data.byteLength > 0) {
            // 关键：单片不 await！Chromium 内部队列保证写序，避免单片 30~200ms 阻塞主线程
            writePromises.push(writer.write(data));
            if (writePromises.length >= MAX_WRITE_BATCH) await drainWrites();
          }
        }
        nextWrite++;
      }

      // 非转封装的批量 write 统一等（此时所有 IO 调用已投递，主线程只等 Chromium 完成）
      await drainWrites();
    };

    /** 写盘失败时清理句柄并删除残缺文件，避免残留半成品 */
    const abortWriter = async () => {
      const w = writer;
      writer = null;
      if (w) {
        await w.abort().catch(() => {});
        if (dir) await dir.removeEntry(w.filename).catch(() => {});
      }
      activeWriters.delete(task.id);
    };

    const safeFlush = async () => {
      try {
        await flush();
      } catch (error) {
        await abortWriter();
        throw error;
      }
    };

    /**
     * 重试波耗尽后仍失败的分片：缺失数在容忍阈值内 → 标记为跳过、推进写盘位置，返回 true；
     * 超过阈值 → 返回 false（由调用方判失败）。
     * TS 源跳 1 片通常只丢几秒画面；fMP4 每片带绝对 tfdt，播放器一般也能接上。
     */
    const trySkipFailed = (): boolean => {
      const failed = task.segments.failed;
      if (failed.length === 0) return true;
      if (failed.length > skipBudget) return false;

      for (const i of [...failed].sort((a, b) => a - b)) {
        if (!skippedIndexes.includes(i)) skippedIndexes.push(i);
      }
      const skippedSet = new Set(skippedIndexes);
      failed.length = 0;
      pendingWaveRetries = [];

      // 队列里可能还排着重试过的失败分片，剔除掉，避免反复请求必然 403 的地址
      for (let k = queue.length - 1; k >= 0; k--) {
        if (skippedSet.has(queue[k]!.idx)) queue.splice(k, 1);
      }

      // 越过连续被跳过的分片，让背压闸门重新放行后续分片
      while (skippedSet.has(nextWrite)) nextWrite++;

      console.warn(
        `[M3U8] 跳过 ${skippedIndexes.length} 个缺失分片 [${skippedIndexes.join(', ')}]（容忍上限 ${skipBudget}）`,
      );
      updateProgress();
      throttledRefresh();
      return true;
    };

    console.log(`[M3U8] 共 ${segments.length} 个媒体分片开始下载...`);

    // 进度心跳：即使单个分片耗时很长（大分片/慢源），UI 也每 500ms 刷新一次
    const progressTicker = setInterval(() => {
      updateProgress();
      refresh();
    }, 500);

    // 无进展保护：连续多轮既派发不了新分片、又没有在途请求，说明卡在缺口上
    let idleRounds = 0;

    try {
      while (
        (queue.length > 0 || inProgress.size > 0) &&
        !cancelledTaskIds.has(task.id) &&
        !signal.aborted
      ) {
        // 暂停：停止派发新分片，已派发的请求自然完成即可
        if (pausedTaskIds.has(task.id)) {
          await delay(200);
          continue;
        }

        let dispatched = 0;
        while (inProgress.size < concurrency && queue.length > 0) {
          // 背压闸门（领先写盘位置不超过 maxBuffered）仅流式模式需要；
          // 内存模式 nextWrite 恒为 0，套用此闸门会在派发 maxBuffered 片后永久关闭
          if (streamMode && queue[0]!.idx - nextWrite >= maxBuffered) break;

          const { seg, idx } = queue.shift()!;
          dispatched++;

          const promise = downloadSegment(seg.url, options.maxRetries, signal)
            .then(async (rawData) => {
              let data = rawData;
              if (seg.encryption) {
                const iv = seg.encryption.ivBuffer;
                const keyData = seg.encryption.uri ? keyCache.get(seg.encryption.uri) : undefined;
                if (keyData && iv) {
                  data = await decryptAES128(data, keyData, iv);
                }
              }
              commit(idx, data);
              task.segments.downloaded++;
              // 重试成功的分片移出失败名单，保证进度与终判准确
              const fi = task.segments.failed.indexOf(idx);
              if (fi !== -1) task.segments.failed.splice(fi, 1);
              updateProgress();
              throttledRefresh();
            })
            .catch((error) => {
              // 取消导致的中止不计入失败
              if (cancelledTaskIds.has(task.id) || signal.aborted) return;
              console.error(`[M3U8] 分片#${idx} 下载失败:`, seg.url, error);
              // 不提交空占位符（会让流式 flush 跳过缺口、留下永久坏段），
              // 记录失败等待重试波重新入队
              if (!task.segments.failed.includes(idx)) task.segments.failed.push(idx);
              pendingWaveRetries.push(idx);
              updateProgress();
              throttledRefresh();
            })
            .finally(() => { inProgress.delete(promise); });

          inProgress.add(promise);
        }

        if (inProgress.size > 0) {
          await Promise.race(inProgress);
        } else if (dispatched === 0) {
          // 既派发不了、又没有任何在途请求 —— 唯一可能是缺口分片失败，写盘无法推进。
          // 原实现在这里既不 await 也不退出，退化成微任务空转，主线程 100% 占用、页面直接卡死。
          const retryable = pendingWaveRetries.filter((i) => (retryCounts.get(i) ?? 0) < MAX_RETRY_WAVES);
          if (retryable.length > 0) {
            for (const i of retryable) retryCounts.set(i, (retryCounts.get(i) ?? 0) + 1);
            retryable.sort((a, b) => a - b);
            // 插到队首：优先补上缺口，否则背压闸门会一直挡住后续分片
            for (const i of [...retryable].reverse()) {
              queue.unshift({ seg: segments[i]!, idx: i });
            }
            console.log(`[M3U8] 重试 ${retryable.length} 个失败分片（优先补缺口）...`);
            pendingWaveRetries = [];
          } else if (trySkipFailed()) {
            // 缺失分片在容忍范围内：跳过缺口，继续写盘后续分片
            await safeFlush();
          } else {
            const list = [...task.segments.failed].sort((a, b) => a - b);
            const shown = list.slice(0, 10).join(', ') + (list.length > 10 ? ` +${list.length - 10}` : '');
            await abortWriter();
            task.status = 'error';
            task.error = t('home.tasks.segmentsFailed', { count: list.length, indexes: shown });
            task.updatedAt = Date.now();
            refresh();
            console.error(`[M3U8] 无法越过分片 #${nextWrite} 的缺口，缺失 ${list.length} 个超过容忍上限 ${skipBudget}，终止任务`);
            return;
          }

          // 防御：既无法重试、也无法推进写盘位置时，绝不允许无限空转
          if (retryable.length === 0 && ++idleRounds > 200) {
            await abortWriter();
            task.status = 'error';
            task.error = '下载停滞：分片缺口无法推进，任务已终止';
            task.updatedAt = Date.now();
            refresh();
            console.error(`[M3U8] 下载停滞：分片 #${nextWrite} 缺口无法推进，终止任务`);
            return;
          }
          if (retryable.length > 0) idleRounds = 0;
          await delay(0);
          continue;
        }

        await safeFlush();

        // 正常路径的重试波：主队列派发完且无在途请求
        if (queue.length === 0 && inProgress.size === 0 && pendingWaveRetries.length > 0) {
          const retryable = pendingWaveRetries.filter((i) => (retryCounts.get(i) ?? 0) < MAX_RETRY_WAVES);
          if (retryable.length > 0) {
            for (const i of retryable) retryCounts.set(i, (retryCounts.get(i) ?? 0) + 1);
            retryable.sort((a, b) => a - b);
            for (const i of [...retryable].reverse()) {
              queue.unshift({ seg: segments[i]!, idx: i });
            }
            console.log(`[M3U8] 重试 ${retryable.length} 个失败分片...`);
            pendingWaveRetries = [];
          }
        }

        // 每轮都让出一次宏任务，保证浏览器能渲染/响应输入（微任务不会让 UI 刷新）
        if (dispatched > 0 || inProgress.size > 0) {
          idleRounds = 0;
        } else if (++idleRounds > 100) {
          await abortWriter();
          task.status = 'error';
          task.error = '下载停滞：长时间没有分片完成，任务已终止';
          refresh();
          return;
        }
        await delay(0);
      }
    } finally {
      clearInterval(progressTicker);
    }

    // ========== 用户取消：中止写入并删除半成品 ==========
    if (cancelledTaskIds.has(task.id) || signal.aborted) {
      cancelledTaskIds.delete(task.id);
      pausedTaskIds.delete(task.id);
      await abortWriter();
      console.log(`[M3U8] 任务已取消: ${task.id}`);
      return;
    }

    // ========== 失败终判：少量缺失（源站缺片）跳过并提示；超过容忍上限才判失败 ==========
    if (!trySkipFailed()) {
      const list = [...task.segments.failed].sort((a, b) => a - b);
      const shown = list.slice(0, 10).join(', ') + (list.length > 10 ? ` +${list.length - 10}` : '');
      await abortWriter();
      task.status = 'error';
      task.error = t('home.tasks.segmentsFailed', { count: list.length, indexes: shown });
      task.updatedAt = Date.now();
      refresh();
      console.error(`[M3U8] 任务失败：${list.length} 个分片重试后仍失败 [${shown}]`);
      return;
    }

    await safeFlush();

    // flush 最后残留的转封装数据（比如只积了 1 片没到 flush 阈值）
    if (streamMode && transmuxer && consecutiveTsPushes > 0) {
      try {
        const chunks = (transmuxer as TsToMp4Transmuxer).flush();
        if (chunks.length > 0) {
          if (!writer && dir) {
            writer = await createDirectoryWriter(dir, fileBase, 'mp4');
            activeWriters.set(task.id, writer);
          }
          if (writer) {
            for (const c of chunks) {
              if (c.byteLength > 0) await writer.write(c);
            }
          }
        }
      } catch (error) {
        await abortWriter();
        throw error;
      }
      consecutiveTsPushes = 0;
    }

    // ========== 流式模式：关闭文件 ==========
    if (streamMode && writer) {
      task.status = 'merging';
      refresh();

      try {
        await writer.close();
      } catch (error) {
        await abortWriter();
        throw error;
      }
      activeWriters.delete(task.id);
      task.savedToDirectory = true;

      const filename = writer.filename;
      task.status = 'completed';
      task.progress = 100;
      task.updatedAt = Date.now();
      task.filename = filename;
      refresh();

      saveCover(task, options, fileBase, dir);
      return;
    }

    // ========== 回退：内存合并 ==========
    const validSegments = collected.filter(
      (s): s is ArrayBuffer => s !== null && s.byteLength > 0
    );
    if (validSegments.length === 0) throw new Error('没有可合并的分片');

    // 如果有 init segment，必须放在最前面
    const formatSource: ArrayBuffer = initSegmentData ?? validSegments[0]!;
    const formatUrl = initSegmentData ? (playlist.initSegment || '') : (segments[0]?.url || '');
    let { ext, mime } = detectFormat(formatUrl, formatSource);
    console.log(`[M3U8] 输出格式: .${ext} (${mime}), init=${!!initSegmentData}`);

    // TS → MP4 转封装（内存模式：全部分片按序推入）
    let allSegments: ArrayBuffer[] = initSegmentData
      ? [initSegmentData, ...validSegments]
      : validSegments;
    if (wantMp4 && ext === 'ts') {
      try {
        const t = new TsToMp4Transmuxer(mp4DurationSeconds || undefined);
        for (const seg of validSegments) t.pushOnly(seg);
        const remuxed = t.flush();
        if (remuxed.length === 0) throw new Error('转封装未产出数据');
        allSegments = remuxed;
        ext = 'mp4';
        mime = 'video/mp4';
        console.log(`[M3U8] 已转封装为 MP4: ${remuxed.length} 个数据块`);
      } catch (error) {
        console.warn('[M3U8] TS 转封装失败（编码可能不兼容 MP4），回退保存原始 TS:', error);
      }
    }

    task.status = 'merging';
    refresh();

    const filename = await mergeAndSave(allSegments, task, { ...options, ext, mime, fileBase });

    task.status = 'completed';
    task.progress = 100;
    task.updatedAt = Date.now();
    task.filename = filename;
    refresh();

    saveCover(task, options, fileBase, dir);
  }

  /** 保存封面（优先写入所选目录，否则走浏览器下载） */
  function saveCover(
    task: DownloadTask,
    options: DownloadOptions,
    fileBase: string,
    dir?: FileSystemDirectoryHandle
  ) {
    if (options.downloadCover === false) {
      console.log('[M3U8] 已关闭封面下载');
      return;
    }
    if (!task.coverUrl) {
      console.warn('[M3U8] 未获取到封面地址，跳过封面下载');
      return;
    }

    fetchCoverBlob(task.coverUrl).then(async (result) => {
      if (!result) {
        console.warn('[M3U8] 封面获取失败，跳过保存');
        return;
      }

      const { blob, ext } = result;
      const filename = `${fileBase}.${ext}`;
      if (dir) {
        try {
          await writeBlobToDirectory(dir, filename, blob);
          console.log(`[M3U8] 封面已保存到所选目录: ${filename}`);
          return;
        } catch (error) {
          console.error('[M3U8] 封面写入目录失败，改为浏览器下载:', error);
        }
      }
      saveImageBlob(blob, filename);
    });
  }

  function sanitizeFilename(name: string): string {
    return name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'video';
  }

  /** 本地时区时间戳 YYYYMMDDHHmmss（toISOString 是 UTC，会造成 8 小时偏差） */
  function localTimestamp(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  }

  /** 根据分片 URL 和首字节判断是 TS 还是 fMP4 */
  function detectFormat(firstUrl: string, firstSegment: ArrayBuffer): { ext: string; mime: string } {
    const url = firstUrl.toLowerCase();
    // 空分片（e.g. 失败占位）不应访问首字节
    const firstByte = firstSegment.byteLength > 0 ? new Uint8Array(firstSegment)[0]! : -1;
    
    // 1. 先看 URL 后缀
    if (url.endsWith('.m4s')) return { ext: 'mp4', mime: 'video/mp4' };
    if (url.endsWith('.mp4')) return { ext: 'mp4', mime: 'video/mp4' };
    if (url.endsWith('.ts')) return { ext: 'ts', mime: 'video/mp2t' };
    
    // 2. 看首字节判断格式
    if (firstByte === 0x47) return { ext: 'ts', mime: 'video/mp2t' };       // TS 同步字节
    if (firstByte === 0x00) {                                               // fMP4: 起始 box 通常是 size
      const view = new DataView(firstSegment);
      const boxType = String.fromCharCode(view.getUint8(4)!, view.getUint8(5)!, view.getUint8(6)!, view.getUint8(7)!);
      if (boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof') {
        return { ext: 'mp4', mime: 'video/mp4' };
      }
    }
    if (firstByte === 0x1a) return { ext: 'ts', mime: 'video/mp2t' };       // TS 变体
    
    // 3. 默认保守：根据 URL 路径关键字
    if (url.includes('mp4') || url.includes('m4s')) return { ext: 'mp4', mime: 'video/mp4' };
    
    console.warn(`[M3U8] 无法确定分片格式 (首字节: 0x${firstByte.toString(16)}), 默认保存为 .ts`);
    return { ext: 'ts', mime: 'video/mp2t' };
  }

  async function downloadSegment(
    url: string,
    maxRetries: number = 3,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> {
    let lastError: Error | undefined;
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      if (signal?.aborted) throw new Error('请求已取消');
      try {
        const data = await fetchSegment(url, signal);
        return data;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (signal?.aborted) throw lastError;
        if (attempt < maxRetries - 1) {
          // 指数退避 + 随机抖动：主流 CDN（如 surrit）高并发下会随机返回 403 限流，
          // 固定 300ms 退避容易反复撞在限流窗口里，抖动可避免同一批分片同时重试
          const backoff = Math.min(6000, 600 * 2 ** attempt) + Math.random() * 400;
          await delay(backoff);
        }
      }
    }
    
    throw lastError;
  }

  async function mergeAndSave(
    segments: ArrayBuffer[], 
    task: DownloadTask, 
    options: DownloadOptions & { ext?: string; mime?: string; fileBase?: string }
  ): Promise<string> {
    const ext = options.ext || 'ts';
    const mime = options.mime || 'video/mp2t';
    
    const totalSize = segments.reduce((sum, seg) => sum + seg.byteLength, 0);
    const firstByte = segments[0] && segments[0].byteLength > 0
      ? new Uint8Array(segments[0])[0]!.toString(16)
      : 'N/A';

    console.log(`[M3U8] 合并完成: ${segments.length} 分片, 总大小 ${(totalSize / 1024 / 1024).toFixed(2)} MB`);
    console.log(`[M3U8] 输出格式: .${ext} (${mime}), 首字节: 0x${firstByte}`);

    // 直接把分片数组交给 Blob，避免再复制一份整文件大小的缓冲（原实现峰值内存 ≈ 2×文件）
    const blob = new Blob(segments, { type: mime });
    const timestamp = localTimestamp();
    const base = options.fileBase || `${task.title || 'video'}_${timestamp}`;
    const filename = `${base}.${ext}`;
    
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    
    // 延迟释放，让下载开始
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    
    console.log(`[M3U8] 文件已下载: ${filename}`);
    return filename;
  }

  function pauseTask(task: DownloadTask) {
    if (task.status === 'downloading') {
      pausedTaskIds.add(task.id);
      task.status = 'paused';
      task.updatedAt = Date.now();
    }
  }

  function resumeTask(task: DownloadTask) {
    if (task.status === 'paused') {
      pausedTaskIds.delete(task.id);
      task.status = 'downloading';
      task.updatedAt = Date.now();
    }
  }

  function cancelTask(task: DownloadTask) {
    if (task.status === 'parsing' || task.status === 'downloading' || task.status === 'merging' || task.status === 'paused') {
      cancelledTaskIds.add(task.id);
      pausedTaskIds.delete(task.id);
      // 立即中止在途请求，避免取消后还要等请求自然结束（最长 60s）
      taskAbortControllers.get(task.id)?.abort();
      task.status = 'cancelled';
    }

    const index = tasks.value.findIndex(t => t.id === task.id);
    if (index > -1) {
      tasks.value.splice(index, 1);
    }
  }

  function generateId(): string {
    return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).substring(2, 15);
  }

  function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  return {
    tasks,
    currentTask,
    isDownloading,
    isTampermonkeyAvailable,
    createTask,
    startDownload,
    pauseTask,
    resumeTask,
    cancelTask,
  };
}
