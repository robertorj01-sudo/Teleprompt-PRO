import { useState, useRef, useEffect, useCallback } from 'react';
import { fixWebmDuration } from '../utils/fixWebmDuration';

export function useVideoRecorder() {
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [isFinalizing, setIsFinalizing] = useState<boolean>(false);
  const [recordingDuration, setRecordingDuration] = useState<number>(0);
  const [recordedVideoUrl, setRecordedVideoUrl] = useState<string | null>(null);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedMimeType, setRecordedMimeType] = useState<string>('video/webm');
  const [activeStream, setActiveStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startTimeRef = useRef<number>(0);
  const isStartingRef = useRef<boolean>(false);
  const stopResolverRef = useRef<((ready: boolean) => void) | null>(null);

  // Revoga URL anterior apenas quando ela é substituída ou desmontada
  useEffect(() => {
    return () => {
      if (recordedVideoUrl) {
        URL.revokeObjectURL(recordedVideoUrl);
      }
    };
  }, [recordedVideoUrl]);

  // Limpeza definitiva apenas ao desmontar o componente raiz
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
    };
  }, []);

  const stopTimerAndTracks = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setActiveStream(null);
  }, []);

  const startRecording = useCallback(async (): Promise<boolean> => {
    if (
      isStartingRef.current ||
      (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive')
    ) {
      return false;
    }

    isStartingRef.current = true;
    setError(null);
    setIsFinalizing(false);

    // Limpa gravação anterior para evitar exibir vídeo antigo caso a nova falhe
    setRecordedVideoUrl(null);
    setRecordedBlob(null);

    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30, max: 30 },
            facingMode: 'user',
          },
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
          },
        });
      } catch {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user' },
            audio: true,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: true,
          });
        }
      }

      streamRef.current = stream;
      setActiveStream(stream);

      // Prioriza codecs acelerados por hardware e estáveis (evita corrupção VP9 em celulares Android)
      const candidateMimeTypes = [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=h264,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9,opus',
        'video/webm',
      ];

      let chosenMimeType = '';
      for (const candidate of candidateMimeTypes) {
        if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate)) {
          chosenMimeType = candidate;
          break;
        }
      }

      const recorderOptions: MediaRecorderOptions = {
        videoBitsPerSecond: 2_500_000,
        audioBitsPerSecond: 128_000,
      };
      if (chosenMimeType) {
        recorderOptions.mimeType = chosenMimeType;
      }

      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, recorderOptions);
      } catch {
        recorder = new MediaRecorder(
          stream,
          chosenMimeType ? { mimeType: chosenMimeType } : undefined
        );
      }

      // Array isolado por sessão para evitar mistura ou reset de timestamps entre gravações
      const sessionChunks: Blob[] = [];
      startTimeRef.current = Date.now();

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          sessionChunks.push(event.data);
        }
      };

      recorder.onerror = () => {
        setError('Erro no codificador de vídeo durante a gravação.');
      };

      recorder.onstop = async () => {
        const elapsedSec = Math.max(1, (Date.now() - startTimeRef.current) / 1000);
        stopTimerAndTracks();

        const resolvedType = recorder.mimeType || chosenMimeType || 'video/webm';
        let finalBlob = new Blob(sessionChunks, { type: resolvedType });

        // Injeta duração real em WebM para evitar "duration=N/A" e corte prematuro nos players
        if (finalBlob.size > 0 && resolvedType.includes('webm')) {
          finalBlob = await fixWebmDuration(finalBlob, elapsedSec);
        }

        if (finalBlob.size > 0) {
          const url = URL.createObjectURL(finalBlob);
          setRecordedMimeType(resolvedType);
          setRecordedBlob(finalBlob);
          setRecordedVideoUrl(url);
        } else {
          setError('Nenhum dado de vídeo foi capturado. Verifique câmera e microfone.');
        }

        mediaRecorderRef.current = null;
        setIsRecording(false);
        setIsFinalizing(false);

        if (stopResolverRef.current) {
          stopResolverRef.current(finalBlob.size > 0);
          stopResolverRef.current = null;
        }
      };

      // Se o sistema operacional encerrar a câmera/microfone externamente, finaliza o arquivo com segurança
      stream.getTracks().forEach((track) => {
        track.onended = () => {
          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
            setIsFinalizing(true);
            try {
              mediaRecorderRef.current.stop();
            } catch {
              // ignore
            }
          }
        };
      });

      // Grava como fluxo contínuo único (sem timeslice 1000ms) para impedir corrupção de clusters e reset de timestamps
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      setRecordingDuration(0);

      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = setInterval(() => {
        setRecordingDuration(Math.floor((Date.now() - startTimeRef.current) / 1000));
      }, 500);

      return true;
    } catch (err) {
      console.error('Erro ao iniciar gravação de vídeo:', err);
      stopTimerAndTracks();
      setError('Permissão de câmera ou microfone não concedida para gravação.');
      setIsRecording(false);
      setIsFinalizing(false);
      return false;
    } finally {
      isStartingRef.current = false;
    }
  }, [stopTimerAndTracks]);

  const stopRecording = useCallback((): Promise<boolean> => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      stopTimerAndTracks();
      setIsRecording(false);
      setIsFinalizing(false);
      return Promise.resolve(false);
    }

    setIsRecording(false);
    setIsFinalizing(true);

    return new Promise<boolean>((resolve) => {
      stopResolverRef.current = resolve;
      try {
        if (recorder.state === 'recording') {
          recorder.requestData();
        }
        recorder.stop();
      } catch {
        stopResolverRef.current = null;
        stopTimerAndTracks();
        setIsFinalizing(false);
        resolve(false);
      }
    });
  }, [stopTimerAndTracks]);

  const resetRecording = useCallback(() => {
    if (recordedVideoUrl) {
      URL.revokeObjectURL(recordedVideoUrl);
    }
    setRecordedVideoUrl(null);
    setRecordedBlob(null);
    setRecordingDuration(0);
    setError(null);
    setIsFinalizing(false);
  }, [recordedVideoUrl]);

  const fileExtension: 'mp4' | 'webm' = recordedMimeType.includes('mp4') ? 'mp4' : 'webm';

  const downloadRecording = useCallback(
    (baseFileName: string = 'apresentacao-teleprompter') => {
      if (!recordedVideoUrl) return;
      const cleanBase = baseFileName.replace(/\.(webm|mp4)$/i, '');
      const finalName = `${cleanBase}.${fileExtension}`;

      const a = document.createElement('a');
      a.href = recordedVideoUrl;
      a.download = finalName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    },
    [recordedVideoUrl, fileExtension]
  );

  return {
    isRecording,
    isFinalizing,
    recordingDuration,
    recordedVideoUrl,
    recordedBlob,
    recordedMimeType,
    fileExtension,
    activeStream,
    error,
    startRecording,
    stopRecording,
    resetRecording,
    downloadRecording,
  };
}
