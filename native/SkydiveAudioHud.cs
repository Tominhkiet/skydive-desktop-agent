using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// ============================================================================
// 1. RateConverter - Stateful integer-tick linear resampler (zero phase drift)
// ============================================================================
public sealed class RateConverter {
  private readonly int _inRate;
  private readonly int _inChannels;
  private readonly int _outRate;
  private readonly int _frameSamples;
  private readonly long _stepNum;
  private readonly long _stepDen;

  private bool _hasPrev;
  private int _prevSample;
  private long _pos;

  private readonly short[] _frameBuf;
  private int _frameFill;

  public int InputSampleRate { get { return _inRate; } }
  public int InputChannels { get { return _inChannels; } }
  public int OutputSampleRate { get { return _outRate; } }
  public int FrameSamples { get { return _frameSamples; } }

  public RateConverter(int inputSampleRate, int inputChannels, int outputSampleRate, int frameSamples) {
    if (inputSampleRate <= 0) throw new ArgumentOutOfRangeException("inputSampleRate");
    if (inputChannels <= 0) throw new ArgumentOutOfRangeException("inputChannels");
    if (outputSampleRate <= 0) throw new ArgumentOutOfRangeException("outputSampleRate");
    if (frameSamples <= 0) throw new ArgumentOutOfRangeException("frameSamples");

    _inRate = inputSampleRate;
    _inChannels = inputChannels;
    _outRate = outputSampleRate;
    _frameSamples = frameSamples;

    long g = Gcd(_inRate, _outRate);
    _stepNum = _inRate / g;
    _stepDen = _outRate / g;

    _frameBuf = new short[_frameSamples];
    _frameFill = 0;
    _hasPrev = false;
    _prevSample = 0;
    _pos = 0;
  }

  public RateConverter(int inputSampleRate, int inputChannels)
    : this(inputSampleRate, inputChannels, 16000, 320) {
  }

  private static long Gcd(long a, long b) {
    while (b != 0) {
      long t = a % b;
      a = b;
      b = t;
    }
    return a == 0 ? 1 : a;
  }

  public void Reset() {
    _hasPrev = false;
    _prevSample = 0;
    _pos = 0;
    _frameFill = 0;
  }

  private static short ClampSample(long v) {
    if (v > 32767) return 32767;
    if (v < -32768) return -32768;
    return (short)v;
  }

  private void EmitOutputSample(short sample, Action<short[]> onFrame) {
    _frameBuf[_frameFill++] = sample;
    if (_frameFill >= _frameSamples) {
      short[] frame = new short[_frameSamples];
      Buffer.BlockCopy(_frameBuf, 0, frame, 0, _frameSamples * 2);
      _frameFill = 0;
      if (onFrame != null) onFrame(frame);
    }
  }

  private void PushMonoSample(int cur, Action<short[]> onFrame) {
    if (!_hasPrev) {
      _hasPrev = true;
      _prevSample = cur;
      EmitOutputSample(ClampSample(cur), onFrame);
      _pos = _stepNum;
      return;
    }

    int prev = _prevSample;
    long diff = (long)cur - (long)prev;
    while (_pos <= _stepDen) {
      long interp = (long)prev + (diff * _pos) / _stepDen;
      EmitOutputSample(ClampSample(interp), onFrame);
      _pos += _stepNum;
    }

    _pos -= _stepDen;
    _prevSample = cur;
  }

  public void PushFloatInterleaved(float[] samples, int frameCount, Action<short[]> onFrame) {
    if (samples == null || frameCount <= 0) return;
    int ch = _inChannels;
    int maxFrames = samples.Length / ch;
    int count = frameCount < maxFrames ? frameCount : maxFrames;
    float invCh = 1.0f / (float)ch;
    for (int f = 0; f < count; f++) {
      float sum = 0.0f;
      int baseIdx = f * ch;
      for (int c = 0; c < ch; c++) {
        sum += samples[baseIdx + c];
      }
      float mono = sum * invCh;
      if (mono > 1.0f) mono = 1.0f;
      else if (mono < -1.0f) mono = -1.0f;
      int s16 = (int)Math.Round(mono * 32767.0f);
      PushMonoSample(s16, onFrame);
    }
  }

  public void PushPcm16Interleaved(short[] samples, int frameCount, Action<short[]> onFrame) {
    if (samples == null || frameCount <= 0) return;
    int ch = _inChannels;
    int maxFrames = samples.Length / ch;
    int count = frameCount < maxFrames ? frameCount : maxFrames;
    for (int f = 0; f < count; f++) {
      long sum = 0;
      int baseIdx = f * ch;
      for (int c = 0; c < ch; c++) {
        sum += samples[baseIdx + c];
      }
      int mono = (int)(sum / ch);
      PushMonoSample(mono, onFrame);
    }
  }

  public void PushRawBytes(byte[] data, int byteCount, int bitsPerSample, bool isFloat, Action<short[]> onFrame) {
    if (data == null || byteCount <= 0) return;
    int bytesPerSample = bitsPerSample / 8;
    if (bytesPerSample <= 0) return;
    int stride = bytesPerSample * _inChannels;
    int frames = Math.Min(byteCount, data.Length) / stride;
    if (frames <= 0) return;

    if (isFloat && bitsPerSample == 32) {
      if (_inChannels == 2 && frames >= 8) {
        double sqL = 0.0, sqR = 0.0, sqMid = 0.0;
        for (int f = 0; f < frames; f++) {
          int off = f * stride;
          float l = BitConverter.ToSingle(data, off);
          float r = BitConverter.ToSingle(data, off + 4);
          float m = (l + r) * 0.5f;
          sqL += l * l;
          sqR += r * r;
          sqMid += m * m;
        }
        double maxSide = sqL >= sqR ? sqL : sqR;
        int pickMode = (sqMid >= maxSide * 0.72) ? 0 : (sqL >= sqR ? 1 : 2);
        for (int f = 0; f < frames; f++) {
          int off = f * stride;
          float l = BitConverter.ToSingle(data, off);
          float r = BitConverter.ToSingle(data, off + 4);
          float mono = (pickMode == 0) ? ((l + r) * 0.5f) : (pickMode == 1 ? l : r);
          if (mono > 1.0f) mono = 1.0f;
          else if (mono < -1.0f) mono = -1.0f;
          PushMonoSample((int)Math.Round(mono * 32767.0f), onFrame);
        }
        return;
      }
      float invCh = 1.0f / (float)_inChannels;
      for (int f = 0; f < frames; f++) {
        float sum = 0.0f;
        int off = f * stride;
        for (int c = 0; c < _inChannels; c++) {
          sum += BitConverter.ToSingle(data, off + c * 4);
        }
        float mono = sum * invCh;
        if (mono > 1.0f) mono = 1.0f;
        else if (mono < -1.0f) mono = -1.0f;
        PushMonoSample((int)Math.Round(mono * 32767.0f), onFrame);
      }
      return;
    }

    if (bitsPerSample == 16) {
      if (_inChannels == 2 && frames >= 8) {
        double sqL = 0.0, sqR = 0.0, sqMid = 0.0;
        for (int f = 0; f < frames; f++) {
          int off = f * stride;
          int l = BitConverter.ToInt16(data, off);
          int r = BitConverter.ToInt16(data, off + 2);
          int m = (l + r) >> 1;
          sqL += (double)l * l;
          sqR += (double)r * r;
          sqMid += (double)m * m;
        }
        double maxSide = sqL >= sqR ? sqL : sqR;
        int pickMode = (sqMid >= maxSide * 0.72) ? 0 : (sqL >= sqR ? 1 : 2);
        for (int f = 0; f < frames; f++) {
          int off = f * stride;
          int l = BitConverter.ToInt16(data, off);
          int r = BitConverter.ToInt16(data, off + 2);
          int mono = (pickMode == 0) ? ((l + r) >> 1) : (pickMode == 1 ? l : r);
          PushMonoSample(mono, onFrame);
        }
        return;
      }
      for (int f = 0; f < frames; f++) {
        long sum = 0;
        int off = f * stride;
        for (int c = 0; c < _inChannels; c++) {
          sum += BitConverter.ToInt16(data, off + c * 2);
        }
        PushMonoSample((int)(sum / _inChannels), onFrame);
      }
      return;
    }

    if (bitsPerSample == 24) {
      for (int f = 0; f < frames; f++) {
        long sum = 0;
        int off = f * stride;
        for (int c = 0; c < _inChannels; c++) {
          int p = off + c * 3;
          int v24 = data[p] | (data[p + 1] << 8) | ((sbyte)data[p + 2] << 16);
          sum += (v24 >> 8);
        }
        PushMonoSample((int)(sum / _inChannels), onFrame);
      }
      return;
    }

    if (bitsPerSample == 32) {
      for (int f = 0; f < frames; f++) {
        long sum = 0;
        int off = f * stride;
        for (int c = 0; c < _inChannels; c++) {
          int v32 = BitConverter.ToInt32(data, off + c * 4);
          sum += (v32 >> 16);
        }
        PushMonoSample((int)(sum / _inChannels), onFrame);
      }
    }
  }

  public short[][] ProcessFloatInterleaved(float[] samples, int frameCount) {
    List<short[]> frames = new List<short[]>();
    PushFloatInterleaved(samples, frameCount, delegate(short[] f) { frames.Add(f); });
    return frames.ToArray();
  }

  public short[][] ProcessPcm16Interleaved(short[] samples, int frameCount) {
    List<short[]> frames = new List<short[]>();
    PushPcm16Interleaved(samples, frameCount, delegate(short[] f) { frames.Add(f); });
    return frames.ToArray();
  }
}

// ============================================================================
// 2. VoiceGateVad - 20ms zero-trimmed RMS, asymmetric EMA, 2-block hysteresis
// ============================================================================
public enum VoiceGateEventKind {
  None = 0,
  SpeechStart = 1,
  SpeculativePause = 2,
  SpeechResumed = 3,
  FinalEnd = 4,
  CancelledShort = 5
}

public sealed class VoiceGateVad {
  public const int BlockMs = 20;
  public const int BlockSamples = 320;
  public const double FloorMin = 10.0;
  public const double FloorMax = 450.0;
  public const double MinOnsetRms = 36.0;
  public const double AlphaUp = 0.25;
  public const double AlphaDown = 0.22;
  public const double OnsetMultiplier = 2.60;
  public const double SustainMultiplier = 1.65;
  public const int OnsetBlocksRequired = 2;
  public const int MinSpeechMs = 100;
  public const int PreRollBlocks = 6;
  public const int EarlyPauseMs = 240;
  public const int CliffMinEndMs = 460;
  public const int CliffMaxEndMs = 580;
  public const int MaxUtteranceMs = 25000;

  private readonly Queue<short[]> _preRoll = new Queue<short[]>(PreRollBlocks + 2);
  private readonly List<short[]> _utteranceBlocks = new List<short[]>();
  private readonly List<short[]> _onsetPending = new List<short[]>();

  private double _noiseFloor = 20.0;
  private double _currentRms = 0.0;
  private double _peakRms = 0.0;
  private bool _inSpeech = false;
  private int _onsetCount = 0;
  private int _speechMs = 0;
  private int _silenceMs = 0;
  private int _totalUtteranceMs = 0;
  private bool _speculativeFired = false;
  private int _resumedActiveMs = 0;

  public double NoiseFloor { get { return _noiseFloor; } }
  public double CurrentRms { get { return _currentRms; } }
  public bool InSpeech { get { return _inSpeech; } }
  public int SpeechMs { get { return _speechMs; } }
  public int SilenceMs { get { return _silenceMs; } }
  public bool SpeculativeFired { get { return _speculativeFired; } }

  public static double ComputeZeroTrimmedRms(short[] block) {
    if (block == null || block.Length == 0) return 0.0;
    int start = 0;
    int end = block.Length - 1;
    while (start <= end && block[start] == 0) start++;
    while (end >= start && block[end] == 0) end--;
    if (start > end) return 0.0;
    long sumSq = 0;
    int count = end - start + 1;
    for (int i = start; i <= end; i++) {
      long s = block[i];
      sumSq += s * s;
    }
    return Math.Sqrt((double)sumSq / (double)count);
  }

  public void Reset() {
    _preRoll.Clear();
    _utteranceBlocks.Clear();
    _onsetPending.Clear();
    _peakRms = 0.0;
    _inSpeech = false;
    _onsetCount = 0;
    _speechMs = 0;
    _silenceMs = 0;
    _totalUtteranceMs = 0;
    _speculativeFired = false;
    _resumedActiveMs = 0;
  }

  public void ResetAll() {
    Reset();
    _noiseFloor = 20.0;
    _currentRms = 0.0;
  }

  private void UpdateNoiseFloor(double rms) {
    double alpha = (rms > _noiseFloor) ? AlphaUp : AlphaDown;
    double next = _noiseFloor + alpha * (rms - _noiseFloor);
    if (next < FloorMin) next = FloorMin;
    else if (next > FloorMax) next = FloorMax;
    _noiseFloor = next;
  }

  private void EnqueuePreRoll(short[] block) {
    short[] copy = new short[block.Length];
    Buffer.BlockCopy(block, 0, copy, 0, block.Length * 2);
    _preRoll.Enqueue(copy);
    while (_preRoll.Count > PreRollBlocks) {
      _preRoll.Dequeue();
    }
  }

  private void AppendUtteranceBlock(short[] block) {
    short[] copy = new short[block.Length];
    Buffer.BlockCopy(block, 0, copy, 0, block.Length * 2);
    _utteranceBlocks.Add(copy);
    _totalUtteranceMs += BlockMs;
  }

  public VoiceGateEventKind ProcessBlock(short[] block20ms) {
    if (block20ms == null || block20ms.Length == 0) return VoiceGateEventKind.None;

    double rms = ComputeZeroTrimmedRms(block20ms);
    _currentRms = rms;

    double onsetThresh = Math.Max(MinOnsetRms, _noiseFloor * OnsetMultiplier);
    double sustainThresh = Math.Max(MinOnsetRms * 0.65, _noiseFloor * SustainMultiplier);

    if (!_inSpeech) {
      if (rms >= onsetThresh) {
        _onsetCount++;
        short[] copy = new short[block20ms.Length];
        Buffer.BlockCopy(block20ms, 0, copy, 0, block20ms.Length * 2);
        _onsetPending.Add(copy);
        if (rms > _peakRms) _peakRms = rms;

        if (_onsetCount >= OnsetBlocksRequired) {
          _inSpeech = true;
          _utteranceBlocks.Clear();
          foreach (short[] pre in _preRoll) {
            _utteranceBlocks.Add(pre);
          }
          _preRoll.Clear();
          for (int i = 0; i < _onsetPending.Count; i++) {
            _utteranceBlocks.Add(_onsetPending[i]);
          }
          _onsetPending.Clear();
          _speechMs = _onsetCount * BlockMs;
          _totalUtteranceMs = _utteranceBlocks.Count * BlockMs;
          _silenceMs = 0;
          _speculativeFired = false;
          _resumedActiveMs = 0;
          return VoiceGateEventKind.SpeechStart;
        }
        return VoiceGateEventKind.None;
      } else {
        if (_onsetCount > 0) {
          for (int i = 0; i < _onsetPending.Count; i++) {
            EnqueuePreRoll(_onsetPending[i]);
          }
          _onsetPending.Clear();
          _onsetCount = 0;
          _peakRms = 0.0;
        }
        UpdateNoiseFloor(rms);
        EnqueuePreRoll(block20ms);
        return VoiceGateEventKind.None;
      }
    }

    // Currently in speech
    AppendUtteranceBlock(block20ms);

    if (rms >= sustainThresh) {
      _speechMs += BlockMs;
      _silenceMs = 0;
      if (rms > _peakRms) _peakRms = rms;

      if (_speculativeFired) {
        _resumedActiveMs += BlockMs;
        if (_resumedActiveMs >= 60) {
          _speculativeFired = false;
          _resumedActiveMs = 0;
          return VoiceGateEventKind.SpeechResumed;
        }
      }

      if (_totalUtteranceMs >= MaxUtteranceMs) {
        return VoiceGateEventKind.FinalEnd;
      }
      return VoiceGateEventKind.None;
    }

    // Silence block while in speech
    _silenceMs += BlockMs;
    _resumedActiveMs = 0;

    if (!_speculativeFired && _speechMs >= MinSpeechMs && _silenceMs >= EarlyPauseMs) {
      _speculativeFired = true;
      return VoiceGateEventKind.SpeculativePause;
    }

    // Energy-Cliff adaptive end-of-speech window in [460..580] ms
    double cliffThresh = _noiseFloor * 1.25;
    bool cleanCliff = (rms <= cliffThresh && _peakRms >= onsetThresh * 1.25);
    int requiredSilenceMs;
    if (_speechMs <= 1600) {
      requiredSilenceMs = cleanCliff ? CliffMinEndMs : 520;
    } else {
      requiredSilenceMs = cleanCliff ? 520 : CliffMaxEndMs;
    }

    if (_silenceMs >= requiredSilenceMs || _totalUtteranceMs >= MaxUtteranceMs) {
      if (_speechMs < MinSpeechMs) {
        Reset();
        return VoiceGateEventKind.CancelledShort;
      }
      return VoiceGateEventKind.FinalEnd;
    }

    return VoiceGateEventKind.None;
  }

  public short[] GetBufferedPcm16() {
    if (_utteranceBlocks.Count == 0) return new short[0];
    int total = 0;
    for (int i = 0; i < _utteranceBlocks.Count; i++) {
      total += _utteranceBlocks[i].Length;
    }
    short[] result = new short[total];
    int offset = 0;
    for (int i = 0; i < _utteranceBlocks.Count; i++) {
      short[] b = _utteranceBlocks[i];
      Buffer.BlockCopy(b, 0, result, offset * 2, b.Length * 2);
      offset += b.Length;
    }
    return result;
  }

  public short[] TakeBufferedPcm16() {
    short[] pcm = GetBufferedPcm16();
    Reset();
    return pcm;
  }
}

// ============================================================================
// 3. EchoGate - Playback drain tracking + RMS power gate with barge-in hold
// ============================================================================
public sealed class EchoGate {
  public const int EchoTailMs = 150;
  public const int VoiceHoldMs = 400;
  public const double BargeInPowerRatio = 2.25;
  private const double MinBargeInPower = 250000.0; // 500^2

  private readonly object _sync = new object();
  private readonly Stopwatch _clock = Stopwatch.StartNew();
  private long _drainDeadlineMs = -10000;
  private long _voiceHoldUntilMs = -10000;
  private double _speakerPower = 0.0;
  private long _generation = 0;

  public long PlaybackGeneration {
    get { return Interlocked.Read(ref _generation); }
  }

  public double SpeakerPower {
    get { lock (_sync) { return _speakerPower; } }
  }

  public static double ComputeMeanSquarePower(short[] pcm) {
    if (pcm == null || pcm.Length == 0) return 0.0;
    double sumSq = 0.0;
    for (int i = 0; i < pcm.Length; i++) {
      double s = pcm[i];
      sumSq += s * s;
    }
    return sumSq / (double)pcm.Length;
  }

  public void NotifyPlaybackPcm(short[] pcm, int sampleRate) {
    if (pcm == null || pcm.Length == 0) return;
    int rate = sampleRate > 0 ? sampleRate : 24000;
    long durMs = (long)Math.Ceiling(((double)pcm.Length * 1000.0) / (double)rate);
    double pwr = ComputeMeanSquarePower(pcm);
    long now = _clock.ElapsedMilliseconds;
    lock (_sync) {
      long baseMs = _drainDeadlineMs > now ? _drainDeadlineMs : now;
      _drainDeadlineMs = baseMs + durMs;
      if (pwr > _speakerPower) {
        _speakerPower = pwr;
      } else {
        _speakerPower = _speakerPower * 0.70 + pwr * 0.30;
      }
    }
  }

  public void FlushPlayback() {
    Interlocked.Increment(ref _generation);
    lock (_sync) {
      _drainDeadlineMs = 0;
      _voiceHoldUntilMs = 0;
      _speakerPower = 0.0;
    }
  }

  public bool IsPlaying() {
    long now = _clock.ElapsedMilliseconds;
    lock (_sync) {
      return now < _drainDeadlineMs;
    }
  }

  public bool IsInEchoWindow() {
    long now = _clock.ElapsedMilliseconds;
    lock (_sync) {
      return now < (_drainDeadlineMs + EchoTailMs);
    }
  }

  public bool ShouldSuppressMic(short[] micFrame) {
    long now = _clock.ElapsedMilliseconds;
    double micPower = ComputeMeanSquarePower(micFrame);
    lock (_sync) {
      if (now >= _drainDeadlineMs + EchoTailMs) {
        _speakerPower = 0.0;
        return false;
      }

      if (micPower > BargeInPowerRatio * _speakerPower && micPower >= MinBargeInPower) {
        _voiceHoldUntilMs = now + VoiceHoldMs;
        return false;
      }

      if (now < _voiceHoldUntilMs) {
        return false;
      }

      return true;
    }
  }
}

// ============================================================================
// 4. ClapStopDetector - Out-of-band 3-clap emergency stop scanner (10ms frames)
// ============================================================================
public sealed class ClapStopDetector {
  public const long ClapPowerThreshold = 36000000L; // 6000^2
  public const long QuietPowerThreshold = 250000L;  // 500^2
  public const int MinBurstMs = 10;
  public const int MaxBurstMs = 60;
  public const int MinGapMs = 80;
  public const int MaxGapMs = 450;
  public const int RequiredClaps = 3;
  private const int FrameSamples10ms = 160;
  private const int MaxDecayMs = 50;
  private const int CooldownMs = 1500;

  private enum State {
    Idle = 0,
    InBurst = 1,
    Decay = 2,
    InGap = 3
  }

  private readonly Stopwatch _clock = Stopwatch.StartNew();
  private State _state = State.Idle;
  private int _clapCount = 0;
  private int _burstMs = 0;
  private int _decayMs = 0;
  private int _gapMs = 0;
  private int _gapNoiseMs = 0;
  private long _lastTriggerMs = -10000;

  public event Action<string> OnClapEmergencyStop;

  public void Reset() {
    _state = State.Idle;
    _clapCount = 0;
    _burstMs = 0;
    _decayMs = 0;
    _gapMs = 0;
    _gapNoiseMs = 0;
  }

  private static long ComputeSlicePower(short[] samples, int offset, int count) {
    if (count <= 0) return 0;
    long sumSq = 0;
    int end = offset + count;
    for (int i = offset; i < end; i++) {
      long s = samples[i];
      sumSq += s * s;
    }
    return sumSq / count;
  }

  private bool Process10msPower(long power) {
    bool isLoud = power >= ClapPowerThreshold;
    bool isQuiet = power <= QuietPowerThreshold;

    switch (_state) {
      case State.Idle:
        if (isLoud) {
          _state = State.InBurst;
          _burstMs = 10;
          _decayMs = 0;
          _gapMs = 0;
          _gapNoiseMs = 0;
        }
        return false;

      case State.InBurst:
        if (isLoud) {
          _burstMs += 10;
          if (_burstMs > MaxBurstMs) {
            Reset();
          }
          return false;
        }
        if (isQuiet) {
          return CommitClapAndEnterGap();
        }
        _state = State.Decay;
        _decayMs = 10;
        return false;

      case State.Decay:
        if (isQuiet) {
          return CommitClapAndEnterGap();
        }
        if (isLoud) {
          _burstMs += _decayMs + 10;
          _decayMs = 0;
          if (_burstMs > MaxBurstMs) {
            Reset();
          } else {
            _state = State.InBurst;
          }
          return false;
        }
        _decayMs += 10;
        if (_decayMs > MaxDecayMs) {
          Reset();
        }
        return false;

      case State.InGap:
        if (isQuiet) {
          _gapMs += 10;
          _gapNoiseMs = 0;
          if (_gapMs > MaxGapMs) {
            Reset();
          }
          return false;
        }
        if (isLoud) {
          if (_gapMs >= MinGapMs && _gapMs <= MaxGapMs) {
            _state = State.InBurst;
            _burstMs = 10;
            _decayMs = 0;
            _gapNoiseMs = 0;
          } else {
            // Too close to previous clap - restart from this burst
            _clapCount = 0;
            _state = State.InBurst;
            _burstMs = 10;
            _decayMs = 0;
            _gapMs = 0;
            _gapNoiseMs = 0;
          }
          return false;
        }
        // Moderate transition noise in gap
        _gapNoiseMs += 10;
        if (_gapNoiseMs > 20) {
          Reset();
        }
        return false;
    }
    return false;
  }

  private bool CommitClapAndEnterGap() {
    if (_burstMs < MinBurstMs || _burstMs > MaxBurstMs) {
      Reset();
      return false;
    }
    _clapCount++;
    if (_clapCount >= RequiredClaps) {
      Reset();
      long now = _clock.ElapsedMilliseconds;
      if (now - _lastTriggerMs >= CooldownMs) {
        _lastTriggerMs = now;
        Action<string> h = OnClapEmergencyStop;
        if (h != null) h("clap_emergency_stop");
        return true;
      }
      return false;
    }
    _state = State.InGap;
    _gapMs = 10;
    _burstMs = 0;
    _decayMs = 0;
    _gapNoiseMs = 0;
    return false;
  }

  public bool ProcessPcm16(short[] samples16k) {
    if (samples16k == null || samples16k.Length == 0) return false;
    bool fired = false;
    int off = 0;
    while (off + FrameSamples10ms <= samples16k.Length) {
      long pwr = ComputeSlicePower(samples16k, off, FrameSamples10ms);
      if (Process10msPower(pwr)) fired = true;
      off += FrameSamples10ms;
    }
    if (off < samples16k.Length && samples16k.Length - off >= 80) {
      long pwr = ComputeSlicePower(samples16k, off, samples16k.Length - off);
      if (Process10msPower(pwr)) fired = true;
    }
    return fired;
  }
}

// ============================================================================
// 5. SkydiveAudioEngine - Native WASAPI COM + WinMM fallback + full pipeline
// ============================================================================
public sealed class SkydiveAudioEngine : IDisposable {
  // --- WASAPI COM Interop ---
  private static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
  private static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
  private static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
  private static readonly Guid KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = new Guid("00000003-0000-0010-8000-00aa00389b71");
  private static readonly Guid KSDATAFORMAT_SUBTYPE_PCM = new Guid("00000001-0000-0010-8000-00aa00389b71");
  private static readonly Guid PKEY_Device_FriendlyName_FmtId = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");

  private const int eCapture = 1;
  private const int eConsole = 0;
  private const int eCommunications = 2;
  private const uint DEVICE_STATE_ACTIVE = 0x00000001;
  private const uint CLSCTX_ALL = 23;
  private const int AUDCLNT_SHAREMODE_SHARED = 0;
  private const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
  private const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x00000002;
  private const int AUDCLNT_E_DEVICE_INVALIDATED = unchecked((int)0x88890004);
  private const int AUDCLNT_E_SERVICE_NOT_RUNNING = unchecked((int)0x88890010);
  private const int AUDCLNT_S_BUFFER_EMPTY = 0x08890001;

  [StructLayout(LayoutKind.Sequential)]
  private struct PROPERTYKEY {
    public Guid fmtid;
    public uint pid;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROPVARIANT {
    public ushort vt;
    public ushort wReserved1;
    public ushort wReserved2;
    public ushort wReserved3;
    public IntPtr p;
    public IntPtr p2;
  }

  [DllImport("ole32.dll")]
  private static extern int PropVariantClear(ref PROPVARIANT pvar);

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
  }

  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out uint pcDevices);
    [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    [PreserveSig] int GetState(out uint pdwState);
  }

  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IPropertyStore {
    [PreserveSig] int GetCount(out uint cProps);
    [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT propvar);
    [PreserveSig] int Commit();
  }

  [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioClient {
    [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid);
    [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
    [PreserveSig] int GetStreamLatency(out long phnsLatency);
    [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
    [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
    [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr eventHandle);
    [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
  }

  [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
    [PreserveSig] int ReleaseBuffer(uint numFramesRead);
    [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
  }

  // --- WinMM Fallback Interop ---
  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WAVEINCAPSW {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public uint dwFormats;
    public ushort wChannels;
    public ushort wReserved1;
  }

  private delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

  [DllImport("winmm.dll")]
  private static extern int waveInGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  private static extern int waveInGetDevCapsW(IntPtr uDeviceID, out WAVEINCAPSW pwic, uint cbwic);
  [DllImport("winmm.dll")]
  private static extern int waveInOpen(out IntPtr hWaveIn, int uDeviceID, ref WAVEFORMATEX lpFormat, WaveInProc dwCallback, IntPtr dwInstance, int dwFlags);
  [DllImport("winmm.dll")]
  private static extern int waveInPrepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInUnprepareHeader(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInAddBuffer(IntPtr hWaveIn, IntPtr lpWaveInHdr, int uSize);
  [DllImport("winmm.dll")]
  private static extern int waveInStart(IntPtr hWaveIn);
  [DllImport("winmm.dll")]
  private static extern int waveInReset(IntPtr hWaveIn);
  [DllImport("winmm.dll")]
  private static extern int waveInClose(IntPtr hWaveIn);

  private static readonly int[] RecoveryBackoffMs = new int[] { 100, 200, 400, 800, 1600 };
  private const int FirstPacketWatchdogMs = 2000;

  private readonly object _stateLock = new object();
  private readonly object _pipelineLock = new object();
  private readonly VoiceGateVad _vad = new VoiceGateVad();
  private readonly EchoGate _echoGate = new EchoGate();
  private readonly ClapStopDetector _clapDetector = new ClapStopDetector();
  private readonly List<short[]> _manualPcm = new List<short[]>();

  private Thread _captureThread;
  private ManualResetEvent _stopSignal;
  private int _listening = 0;
  private int _continuous = 0;
  private int _speculativeEnabled = 1;
  private int _currentRms = 0;
  private int _disposed = 0;
  private string _healthState = "Healthy";
  private string _preferredDevice = null;
  private string _activeDeviceName = "";
  private int _deviceRotateIndex = 0;

  public event Action<byte[], double, bool> OnVoiceSegmentReady;
  public event Action<string> OnEmergencyStop;
  public event Action<string> OnSpeechResumed;
  public event Action<string> OnHealthStateChanged;

  public string HealthState {
    get { lock (_stateLock) { return _healthState; } }
  }

  public string ActiveDeviceName {
    get { lock (_stateLock) { return _activeDeviceName; } }
  }

  public bool IsListening {
    get { return Interlocked.CompareExchange(ref _listening, 0, 0) != 0; }
  }

  public bool IsContinuous {
    get { return Interlocked.CompareExchange(ref _continuous, 0, 0) != 0; }
  }

  public bool SpeculativeEnabled {
    get { return Interlocked.CompareExchange(ref _speculativeEnabled, 0, 0) != 0; }
    set { Interlocked.Exchange(ref _speculativeEnabled, value ? 1 : 0); }
  }

  public int CurrentRms {
    get { return Interlocked.CompareExchange(ref _currentRms, 0, 0); }
  }

  public bool IsSpeaking {
    get { lock (_pipelineLock) { return _vad.InSpeech; } }
  }

  public VoiceGateVad Vad { get { return _vad; } }
  public EchoGate EchoGate { get { return _echoGate; } }
  public ClapStopDetector ClapDetector { get { return _clapDetector; } }

  public SkydiveAudioEngine() {
    _clapDetector.OnClapEmergencyStop += delegate(string reason) {
      Action<string> h = OnEmergencyStop;
      if (h != null) {
        Action<string> capH = h;
        string capR = reason;
        SkydiveExecutionState.DispatchToUi(delegate() { capH(capR); });
      }
    };
  }

  private void SetHealthState(string state) {
    bool changed = false;
    lock (_stateLock) {
      if (!string.Equals(_healthState, state, StringComparison.Ordinal)) {
        _healthState = state;
        changed = true;
      }
    }
    if (changed) {
      Action<string> h = OnHealthStateChanged;
      if (h != null) {
        Action<string> capH = h;
        string capS = state;
        SkydiveExecutionState.DispatchToUi(delegate() { capH(capS); });
      }
    }
  }

  public string[] ListCaptureDevices() {
    List<string> results = new List<string>();
    IMMDeviceEnumerator enumerator = null;
    IMMDeviceCollection collection = null;
    try {
      Type enumType = Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator);
      if (enumType != null) {
        enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumType);
        if (enumerator != null && enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, out collection) == 0 && collection != null) {
          uint count = 0;
          if (collection.GetCount(out count) == 0) {
            for (uint i = 0; i < count; i++) {
              IMMDevice dev = null;
              try {
                if (collection.Item(i, out dev) == 0 && dev != null) {
                  string name = ReadDeviceFriendlyName(dev);
                  if (!string.IsNullOrEmpty(name)) results.Add(name);
                }
              } finally {
                if (dev != null) Marshal.ReleaseComObject(dev);
              }
            }
          }
        }
      }
    } catch {
      // Fallback below
    } finally {
      if (collection != null) { try { Marshal.ReleaseComObject(collection); } catch {} }
      if (enumerator != null) { try { Marshal.ReleaseComObject(enumerator); } catch {} }
    }

    if (results.Count == 0) {
      try {
        int n = waveInGetNumDevs();
        uint sz = (uint)Marshal.SizeOf(typeof(WAVEINCAPSW));
        for (int i = 0; i < n; i++) {
          WAVEINCAPSW caps;
          if (waveInGetDevCapsW(new IntPtr(i), out caps, sz) == 0 && !string.IsNullOrEmpty(caps.szPname)) {
            results.Add(caps.szPname.Trim());
          }
        }
      } catch {}
    }

    return results.ToArray();
  }

  private static string ReadDeviceFriendlyName(IMMDevice dev) {
    IPropertyStore store = null;
    try {
      if (dev.OpenPropertyStore(0, out store) != 0 || store == null) return "";
      PROPERTYKEY key = new PROPERTYKEY();
      key.fmtid = PKEY_Device_FriendlyName_FmtId;
      key.pid = 14;
      PROPVARIANT pv;
      if (store.GetValue(ref key, out pv) == 0) {
        try {
          if (pv.vt == 31 && pv.p != IntPtr.Zero) {
            return Marshal.PtrToStringUni(pv.p) ?? "";
          }
        } finally {
          PropVariantClear(ref pv);
        }
      }
    } catch {
    } finally {
      if (store != null) { try { Marshal.ReleaseComObject(store); } catch {} }
    }
    string id;
    if (dev.GetId(out id) == 0 && !string.IsNullOrEmpty(id)) return id;
    return "";
  }

  public bool StartListening(bool continuous) {
    return StartListening(continuous, null);
  }

  public bool StartListening(bool continuous, string deviceNameOrId) {
    if (Interlocked.CompareExchange(ref _disposed, 0, 0) != 0) return false;
    lock (_stateLock) {
      Interlocked.Exchange(ref _continuous, continuous ? 1 : 0);
      _preferredDevice = deviceNameOrId;
      _deviceRotateIndex = 0;
      if (Interlocked.CompareExchange(ref _listening, 1, 0) != 0) {
        lock (_pipelineLock) {
          _vad.Reset();
          _manualPcm.Clear();
        }
        return true;
      }

      lock (_pipelineLock) {
        _vad.Reset();
        _clapDetector.Reset();
        _manualPcm.Clear();
      }

      _stopSignal = new ManualResetEvent(false);
      _captureThread = new Thread(CaptureLoopEntry);
      _captureThread.IsBackground = true;
      _captureThread.Name = "SkydiveAudioCapture";
      try { _captureThread.SetApartmentState(ApartmentState.MTA); } catch {}
      _captureThread.Start();
      return true;
    }
  }

  public void StopListening() {
    Thread toJoin = null;
    ManualResetEvent sig = null;
    lock (_stateLock) {
      if (Interlocked.Exchange(ref _listening, 0) == 0) return;
      sig = _stopSignal;
      toJoin = _captureThread;
      _captureThread = null;
      _stopSignal = null;
    }
    if (sig != null) {
      try { sig.Set(); } catch {}
    }
    if (toJoin != null && toJoin != Thread.CurrentThread) {
      try { toJoin.Join(1500); } catch {}
    }
    if (sig != null) {
      try { sig.Dispose(); } catch {}
    }
  }

  public byte[] FlushCurrentUtterance() {
    short[] pcm = null;
    lock (_pipelineLock) {
      if (IsContinuous) {
        pcm = _vad.TakeBufferedPcm16();
      } else {
        pcm = FlattenBlocks(_manualPcm);
        _manualPcm.Clear();
        _vad.Reset();
      }
    }
    if (pcm == null || pcm.Length < 320) return null;
    return EncodeWav16k(pcm);
  }

  private static short[] FlattenBlocks(List<short[]> blocks) {
    if (blocks == null || blocks.Count == 0) return new short[0];
    int total = 0;
    for (int i = 0; i < blocks.Count; i++) total += blocks[i].Length;
    short[] flat = new short[total];
    int pos = 0;
    for (int i = 0; i < blocks.Count; i++) {
      short[] b = blocks[i];
      Buffer.BlockCopy(b, 0, flat, pos * 2, b.Length * 2);
      pos += b.Length;
    }
    return flat;
  }

  private void HandleFrame20ms(short[] block320) {
    if (block320 == null || block320.Length == 0) return;

    // 1. Out-of-band 3-clap emergency stop runs unconditionally
    _clapDetector.ProcessPcm16(block320);

    // 2. Echo gate suppresses speaker feedback unless barge-in > 2.25x speaker power
    bool suppressed = _echoGate.ShouldSuppressMic(block320);
    if (suppressed) {
      Interlocked.Exchange(ref _currentRms, 0);
      return;
    }

    double rms = VoiceGateVad.ComputeZeroTrimmedRms(block320);
    Interlocked.Exchange(ref _currentRms, (int)Math.Round(rms));

    byte[] emitWav = null;
    double emitSec = 0.0;
    bool emitSpec = false;
    bool fireResumed = false;

    lock (_pipelineLock) {
      if (!IsContinuous) {
        short[] copy = new short[block320.Length];
        Buffer.BlockCopy(block320, 0, copy, 0, block320.Length * 2);
        _manualPcm.Add(copy);
        // Cap manual buffer at 30 seconds (1500 blocks)
        if (_manualPcm.Count > 1500) {
          _manualPcm.RemoveAt(0);
        }
        return;
      }

      VoiceGateEventKind ev = _vad.ProcessBlock(block320);
      if (ev == VoiceGateEventKind.SpeculativePause && SpeculativeEnabled) {
        short[] snap = _vad.GetBufferedPcm16();
        if (snap.Length >= 640) {
          emitWav = EncodeWav16k(snap);
          emitSec = (double)snap.Length / 16000.0;
          emitSpec = true;
        }
      } else if (ev == VoiceGateEventKind.SpeechResumed) {
        fireResumed = true;
      } else if (ev == VoiceGateEventKind.FinalEnd) {
        short[] full = _vad.TakeBufferedPcm16();
        if (full.Length >= 640) {
          emitWav = EncodeWav16k(full);
          emitSec = (double)full.Length / 16000.0;
          emitSpec = false;
        }
      }
    }

    if (fireResumed) {
      Action<string> rh = OnSpeechResumed;
      if (rh != null) {
        Action<string> capRh = rh;
        SkydiveExecutionState.DispatchToUi(delegate() { capRh("speech_resumed"); });
      }
    }

    if (emitWav != null && emitWav.Length > 44) {
      Action<byte[], double, bool> vh = OnVoiceSegmentReady;
      if (vh != null) {
        Action<byte[], double, bool> capVh = vh;
        byte[] w = emitWav;
        double sec = emitSec;
        bool sp = emitSpec;
        SkydiveExecutionState.DispatchToUi(delegate() { capVh(w, sec, sp); });
      }
    }
  }

  private void CaptureLoopEntry() {
    int backoffIdx = 0;
    int wasapiConsecutiveFails = 0;
    ManualResetEvent stopSig = _stopSignal;

    while (IsListening && stopSig != null) {
      bool wasapiOk = RunWasapiSession(stopSig);
      if (!IsListening) break;

      if (wasapiOk) {
        backoffIdx = 0;
        wasapiConsecutiveFails = 0;
        continue;
      }

      wasapiConsecutiveFails++;
      SetHealthState(wasapiConsecutiveFails >= 3 ? "Degraded" : "Recovering");

      // Automatic WinMM waveInOpen fallback if WASAPI initialization/capture fails
      if (wasapiConsecutiveFails >= 2) {
        bool winmmOk = RunWinMmFallbackSession(stopSig);
        if (!IsListening) break;
        if (winmmOk) {
          wasapiConsecutiveFails = 0;
          backoffIdx = 0;
          continue;
        }
      }

      int delay = RecoveryBackoffMs[Math.Min(backoffIdx, RecoveryBackoffMs.Length - 1)];
      if (backoffIdx < RecoveryBackoffMs.Length - 1) backoffIdx++;
      if (stopSig.WaitOne(delay)) break;
    }
  }

  private sealed class WasapiCaptureStream : IDisposable {
    public string DeviceId;
    public string DeviceName;
    public int Score;
    public IMMDevice Device;
    public IAudioClient AudioClient;
    public IAudioCaptureClient CaptureClient;
    public IntPtr MixFmtPtr;
    public int SampleRate;
    public int Channels;
    public int BitsPerSample;
    public int BlockAlign;
    public bool IsFloat;
    public RateConverter Converter;
    public byte[] Scratch;
    public double LastRms;
    public long LastActiveMs;
    public bool ReceivedPacket;
    public bool Invalidated;
    public readonly List<short[]> TickFrames = new List<short[]>();

    public void Dispose() {
      if (AudioClient != null) { try { AudioClient.Stop(); } catch {} }
      if (MixFmtPtr != IntPtr.Zero) { try { Marshal.FreeCoTaskMem(MixFmtPtr); } catch {} MixFmtPtr = IntPtr.Zero; }
      if (CaptureClient != null) { try { Marshal.ReleaseComObject(CaptureClient); } catch {} CaptureClient = null; }
      if (AudioClient != null) { try { Marshal.ReleaseComObject(AudioClient); } catch {} AudioClient = null; }
      if (Device != null) { try { Marshal.ReleaseComObject(Device); } catch {} Device = null; }
    }
  }

  private static int ScoreCaptureDeviceName(string name, bool isComm, bool isConsole) {
    int score = 0;
    string n = (name ?? "").ToLowerInvariant();
    if (n.Contains("headset") || n.Contains("hands-free") || n.Contains("bluetooth") ||
        n.Contains("airpods") || n.Contains("hoco") || n.Contains("usb") ||
        n.Contains("jabra") || n.Contains("logitech") || n.Contains("razer") ||
        n.Contains("hyperx") || n.Contains("yeti") || n.Contains("fifine") || n.Contains("shure")) {
      score += 300;
    }
    if (n.Contains("microphone array")) {
      score += 220;
    }
    if (isComm) score += 90;
    if (isConsole) score += 70;
    if (n.StartsWith("microphone (realtek")) {
      score -= 60;
    }
    return score;
  }

  private static int GetActiveCaptureEndpointCount(IMMDeviceEnumerator enumerator) {
    IMMDeviceCollection col = null;
    try {
      if (enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, out col) == 0 && col != null) {
        uint cnt = 0;
        if (col.GetCount(out cnt) == 0) return (int)cnt;
      }
    } catch {} finally {
      if (col != null) { try { Marshal.ReleaseComObject(col); } catch {} }
    }
    return -1;
  }

  private List<WasapiCaptureStream> OpenWasapiStreams(IMMDeviceEnumerator enumerator) {
    List<WasapiCaptureStream> opened = new List<WasapiCaptureStream>();
    string commId = "";
    string conId = "";

    IMMDevice commDev = null;
    try {
      if (enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications, out commDev) == 0 && commDev != null) {
        string id;
        if (commDev.GetId(out id) == 0 && !string.IsNullOrEmpty(id)) commId = id;
      }
    } catch {} finally {
      if (commDev != null) { try { Marshal.ReleaseComObject(commDev); } catch {} }
    }

    IMMDevice conDev = null;
    try {
      if (enumerator.GetDefaultAudioEndpoint(eCapture, eConsole, out conDev) == 0 && conDev != null) {
        string id;
        if (conDev.GetId(out id) == 0 && !string.IsNullOrEmpty(id)) conId = id;
      }
    } catch {} finally {
      if (conDev != null) { try { Marshal.ReleaseComObject(conDev); } catch {} }
    }

    List<KeyValuePair<string, int>> rankedIds = new List<KeyValuePair<string, int>>();
    string pref = _preferredDevice;
    bool hasPref = !string.IsNullOrEmpty(pref) && !string.Equals(pref, "auto", StringComparison.OrdinalIgnoreCase);

    IMMDeviceCollection col = null;
    try {
      if (enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, out col) == 0 && col != null) {
        uint cnt = 0;
        col.GetCount(out cnt);
        for (uint i = 0; i < cnt; i++) {
          IMMDevice cand = null;
          try {
            if (col.Item(i, out cand) == 0 && cand != null) {
              string name = ReadDeviceFriendlyName(cand);
              string id;
              if (cand.GetId(out id) != 0 || string.IsNullOrEmpty(id)) continue;
              if (hasPref) {
                if (string.Equals(name, pref, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(id, pref, StringComparison.OrdinalIgnoreCase) ||
                    (name != null && name.IndexOf(pref, StringComparison.OrdinalIgnoreCase) >= 0)) {
                  rankedIds.Add(new KeyValuePair<string, int>(id, 1000));
                  break;
                }
                continue;
              }
              int sc = ScoreCaptureDeviceName(
                name,
                string.Equals(id, commId, StringComparison.OrdinalIgnoreCase),
                string.Equals(id, conId, StringComparison.OrdinalIgnoreCase)
              );
              rankedIds.Add(new KeyValuePair<string, int>(id, sc));
            }
          } finally {
            if (cand != null) { try { Marshal.ReleaseComObject(cand); } catch {} }
          }
        }
      }
    } catch {} finally {
      if (col != null) { try { Marshal.ReleaseComObject(col); } catch {} }
    }

    rankedIds.Sort(delegate(KeyValuePair<string, int> a, KeyValuePair<string, int> b) {
      return b.Value.CompareTo(a.Value);
    });

    int maxOpen = hasPref ? 1 : 4;
    for (int i = 0; i < rankedIds.Count && opened.Count < maxOpen; i++) {
      IMMDevice dev = null;
      IAudioClient ac = null;
      IAudioCaptureClient cap = null;
      IntPtr pFmt = IntPtr.Zero;
      try {
        if (enumerator.GetDevice(rankedIds[i].Key, out dev) != 0 || dev == null) continue;
        string devName = ReadDeviceFriendlyName(dev);

        Guid iidClient = IID_IAudioClient;
        object objClient;
        if (dev.Activate(ref iidClient, CLSCTX_ALL, IntPtr.Zero, out objClient) != 0 || objClient == null) {
          Marshal.ReleaseComObject(dev);
          continue;
        }
        ac = (IAudioClient)objClient;

        if (ac.GetMixFormat(out pFmt) != 0 || pFmt == IntPtr.Zero) {
          Marshal.ReleaseComObject(ac);
          Marshal.ReleaseComObject(dev);
          continue;
        }

        WAVEFORMATEX wfx = (WAVEFORMATEX)Marshal.PtrToStructure(pFmt, typeof(WAVEFORMATEX));
        bool isFloat = (wfx.wFormatTag == 3);
        if (wfx.wFormatTag == 0xFFFE && wfx.cbSize >= 22) {
          byte[] subGuidBytes = new byte[16];
          Marshal.Copy(new IntPtr(pFmt.ToInt64() + 24), subGuidBytes, 0, 16);
          Guid sub = new Guid(subGuidBytes);
          if (sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) isFloat = true;
          else if (sub == KSDATAFORMAT_SUBTYPE_PCM) isFloat = false;
        }

        int sampleRate = (int)wfx.nSamplesPerSec;
        int channels = (int)wfx.nChannels;
        int bitsPerSample = (int)wfx.wBitsPerSample;
        int blockAlign = (int)wfx.nBlockAlign;
        if (sampleRate <= 0 || channels <= 0 || blockAlign <= 0) {
          Marshal.FreeCoTaskMem(pFmt);
          Marshal.ReleaseComObject(ac);
          Marshal.ReleaseComObject(dev);
          continue;
        }

        long hnsBuffer = 1000000L; // 100ms shared buffer
        if (ac.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, hnsBuffer, 0, pFmt, IntPtr.Zero) != 0) {
          Marshal.FreeCoTaskMem(pFmt);
          Marshal.ReleaseComObject(ac);
          Marshal.ReleaseComObject(dev);
          continue;
        }

        Guid iidCap = IID_IAudioCaptureClient;
        object objCap;
        if (ac.GetService(ref iidCap, out objCap) != 0 || objCap == null) {
          Marshal.FreeCoTaskMem(pFmt);
          Marshal.ReleaseComObject(ac);
          Marshal.ReleaseComObject(dev);
          continue;
        }
        cap = (IAudioCaptureClient)objCap;

        if (ac.Start() != 0) {
          Marshal.ReleaseComObject(cap);
          Marshal.FreeCoTaskMem(pFmt);
          Marshal.ReleaseComObject(ac);
          Marshal.ReleaseComObject(dev);
          continue;
        }

        WasapiCaptureStream st = new WasapiCaptureStream();
        st.DeviceId = rankedIds[i].Key;
        st.DeviceName = devName ?? "";
        st.Score = rankedIds[i].Value;
        st.Device = dev;
        st.AudioClient = ac;
        st.CaptureClient = cap;
        st.MixFmtPtr = pFmt;
        st.SampleRate = sampleRate;
        st.Channels = channels;
        st.BitsPerSample = bitsPerSample;
        st.BlockAlign = blockAlign;
        st.IsFloat = isFloat;
        st.Converter = new RateConverter(sampleRate, channels, 16000, 320);
        st.Scratch = new byte[Math.Max(4096, blockAlign * 2048)];
        st.LastActiveMs = -10000;
        opened.Add(st);
      } catch {
        if (cap != null) { try { Marshal.ReleaseComObject(cap); } catch {} }
        if (pFmt != IntPtr.Zero) { try { Marshal.FreeCoTaskMem(pFmt); } catch {} }
        if (ac != null) { try { Marshal.ReleaseComObject(ac); } catch {} }
        if (dev != null) { try { Marshal.ReleaseComObject(dev); } catch {} }
      }
    }

    return opened;
  }

  private bool RunWasapiSession(ManualResetEvent stopSig) {
    IMMDeviceEnumerator enumerator = null;
    List<WasapiCaptureStream> streams = null;

    try {
      Type enumType = Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator);
      if (enumType == null) return false;
      enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumType);
      if (enumerator == null) return false;

      int initialEndpointCount = GetActiveCaptureEndpointCount(enumerator);
      streams = OpenWasapiStreams(enumerator);
      if (streams == null || streams.Count == 0) return false;

      WasapiCaptureStream activeStream = streams[0];
      lock (_stateLock) { _activeDeviceName = activeStream.DeviceName; }

      Stopwatch sessionClock = Stopwatch.StartNew();
      long lastTopologyCheckMs = 0;
      bool receivedAnyPacket = false;

      while (IsListening) {
        if (stopSig.WaitOne(10)) break;
        long nowMs = sessionClock.ElapsedMilliseconds;

        // Periodically detect newly plugged/unplugged Bluetooth headsets or USB mics
        if (nowMs - lastTopologyCheckMs >= 2500) {
          lastTopologyCheckMs = nowMs;
          int curCnt = GetActiveCaptureEndpointCount(enumerator);
          if (curCnt > 0 && initialEndpointCount > 0 && curCnt != initialEndpointCount) {
            return true; // Clean hot-reopen with 0 backoff
          }
        }

        WasapiCaptureStream bestSpeaking = null;
        double bestRms = 0.0;

        for (int si = 0; si < streams.Count; si++) {
          WasapiCaptureStream s = streams[si];
          s.TickFrames.Clear();
          if (s.Invalidated) continue;

          uint packetFrames = 0;
          int hrNext = s.CaptureClient.GetNextPacketSize(out packetFrames);
          if (hrNext == AUDCLNT_E_DEVICE_INVALIDATED || hrNext == AUDCLNT_E_SERVICE_NOT_RUNNING || hrNext < 0) {
            s.Invalidated = true;
            if (s == activeStream) {
              SetHealthState("Recovering");
              return false;
            }
            continue;
          }

          double tickMaxRms = 0.0;
          while (packetFrames > 0 && IsListening) {
            IntPtr pData;
            uint numFrames;
            uint flags;
            ulong devPos;
            ulong qpcPos;
            int hrBuf = s.CaptureClient.GetBuffer(out pData, out numFrames, out flags, out devPos, out qpcPos);
            if (hrBuf == AUDCLNT_S_BUFFER_EMPTY) break;
            if (hrBuf == AUDCLNT_E_DEVICE_INVALIDATED || hrBuf == AUDCLNT_E_SERVICE_NOT_RUNNING || hrBuf < 0) {
              s.Invalidated = true;
              break;
            }

            try {
              if (numFrames > 0) {
                int byteLen = (int)numFrames * s.BlockAlign;
                if (s.Scratch.Length < byteLen) s.Scratch = new byte[byteLen];
                if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || pData == IntPtr.Zero) {
                  Array.Clear(s.Scratch, 0, byteLen);
                } else {
                  Marshal.Copy(pData, s.Scratch, 0, byteLen);
                }

                s.Converter.PushRawBytes(s.Scratch, byteLen, s.BitsPerSample, s.IsFloat, delegate(short[] f20) {
                  if (!s.ReceivedPacket) s.ReceivedPacket = true;
                  if (!receivedAnyPacket) {
                    receivedAnyPacket = true;
                    SetHealthState("Healthy");
                  }
                  double r = VoiceGateVad.ComputeZeroTrimmedRms(f20);
                  if (r > tickMaxRms) tickMaxRms = r;
                  s.TickFrames.Add(f20);
                });
              }
            } finally {
              s.CaptureClient.ReleaseBuffer(numFrames);
            }

            hrNext = s.CaptureClient.GetNextPacketSize(out packetFrames);
            if (hrNext < 0) {
              s.Invalidated = true;
              break;
            }
          }

          if (s.TickFrames.Count > 0) {
            s.LastRms = tickMaxRms;
            if (tickMaxRms >= 18.0) s.LastActiveMs = nowMs;
            if (tickMaxRms > bestRms) {
              bestRms = tickMaxRms;
              bestSpeaking = s;
            }
          }
        }

        // Auto-lock onto whichever live capture endpoint actually hears speech!
        if (streams.Count > 1 && bestSpeaking != null && bestSpeaking != activeStream && bestRms >= 28.0) {
          bool activeQuiet = (activeStream.LastRms < 15.0) &&
                             ((nowMs - activeStream.LastActiveMs >= 1000) || !IsSpeaking);
          if (activeQuiet && bestRms > activeStream.LastRms * 2.2) {
            lock (_pipelineLock) {
              if (!_vad.InSpeech) _vad.Reset();
            }
            activeStream = bestSpeaking;
            lock (_stateLock) { _activeDeviceName = activeStream.DeviceName; }
          }
        }

        // Feed frames from the locked active endpoint into VAD/EchoGate/Clap pipeline
        for (int fi = 0; fi < activeStream.TickFrames.Count; fi++) {
          HandleFrame20ms(activeStream.TickFrames[fi]);
        }

        if (activeStream.Invalidated) {
          SetHealthState("Recovering");
          return false;
        }

        // Only trigger watchdog if ZERO endpoints delivered any WASAPI packet at all
        if (!receivedAnyPacket && nowMs >= FirstPacketWatchdogMs) {
          SetHealthState("Recovering");
          return false;
        }
      }

      return true;
    } catch {
      return false;
    } finally {
      if (streams != null) {
        for (int i = 0; i < streams.Count; i++) {
          try { streams[i].Dispose(); } catch {}
        }
      }
      if (enumerator != null) { try { Marshal.ReleaseComObject(enumerator); } catch {} }
    }
  }

  private bool RunWinMmFallbackSession(ManualResetEvent stopSig) {
    IntPtr hWave = IntPtr.Zero;
    List<IntPtr> hdrPtrs = new List<IntPtr>();
    List<IntPtr> bufPtrs = new List<IntPtr>();
    int activeFlag = 1;
    int gotFirst = 0;

    try {
      if (waveInGetNumDevs() <= 0) return false;

      int[][] candidates = new int[][] {
        new int[] { 48000, 2 },
        new int[] { 44100, 2 },
        new int[] { 16000, 1 }
      };

      int openedRate = 0;
      int openedCh = 0;
      RateConverter conv = null;
      WaveInProc cb = null;

      cb = delegate(IntPtr hwi, uint uMsg, IntPtr dwInst, IntPtr dwParam1, IntPtr dwParam2) {
        if (uMsg != 0x3C0 || dwParam1 == IntPtr.Zero) return;
        if (Interlocked.CompareExchange(ref activeFlag, 0, 0) == 0) return;
        try {
          WAVEHDR hdr = (WAVEHDR)Marshal.PtrToStructure(dwParam1, typeof(WAVEHDR));
          if (hdr.dwBytesRecorded > 0 && hdr.lpData != IntPtr.Zero && conv != null) {
            byte[] tmp = new byte[hdr.dwBytesRecorded];
            Marshal.Copy(hdr.lpData, tmp, 0, tmp.Length);
            conv.PushRawBytes(tmp, tmp.Length, 16, false, delegate(short[] f20) {
              if (Interlocked.Exchange(ref gotFirst, 1) == 0) {
                SetHealthState("Degraded");
              }
              HandleFrame20ms(f20);
            });
          }
          if (Interlocked.CompareExchange(ref activeFlag, 0, 0) != 0 && hWave != IntPtr.Zero) {
            waveInAddBuffer(hWave, dwParam1, Marshal.SizeOf(typeof(WAVEHDR)));
          }
        } catch {}
      };

      for (int i = 0; i < candidates.Length; i++) {
        WAVEFORMATEX fmt = new WAVEFORMATEX();
        fmt.wFormatTag = 1;
        fmt.nSamplesPerSec = (uint)candidates[i][0];
        fmt.nChannels = (ushort)candidates[i][1];
        fmt.wBitsPerSample = 16;
        fmt.nBlockAlign = (ushort)(fmt.nChannels * 2);
        fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
        fmt.cbSize = 0;
        if (waveInOpen(out hWave, -1, ref fmt, cb, IntPtr.Zero, 0x00030000) == 0 && hWave != IntPtr.Zero) {
          openedRate = candidates[i][0];
          openedCh = candidates[i][1];
          break;
        }
      }

      if (hWave == IntPtr.Zero) return false;
      conv = new RateConverter(openedRate, openedCh, 16000, 320);

      int bufSize = ((openedRate * openedCh * 2 * 40) / 1000) & ~15;
      int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
      for (int i = 0; i < 6; i++) {
        IntPtr dataPtr = Marshal.AllocHGlobal(bufSize);
        IntPtr hdrPtr = Marshal.AllocHGlobal(hdrSize);
        WAVEHDR hdr = new WAVEHDR();
        hdr.lpData = dataPtr;
        hdr.dwBufferLength = (uint)bufSize;
        Marshal.StructureToPtr(hdr, hdrPtr, false);
        waveInPrepareHeader(hWave, hdrPtr, hdrSize);
        waveInAddBuffer(hWave, hdrPtr, hdrSize);
        bufPtrs.Add(dataPtr);
        hdrPtrs.Add(hdrPtr);
      }

      if (waveInStart(hWave) != 0) return false;

      Stopwatch wd = Stopwatch.StartNew();
      while (IsListening) {
        if (stopSig.WaitOne(50)) break;
        if (Interlocked.CompareExchange(ref gotFirst, 0, 0) == 0 && wd.ElapsedMilliseconds >= FirstPacketWatchdogMs) {
          return false;
        }
      }

      GC.KeepAlive(cb);
      return true;
    } catch {
      return false;
    } finally {
      Interlocked.Exchange(ref activeFlag, 0);
      if (hWave != IntPtr.Zero) {
        try { waveInReset(hWave); } catch {}
        int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));
        for (int i = 0; i < hdrPtrs.Count; i++) {
          try { waveInUnprepareHeader(hWave, hdrPtrs[i], hdrSize); } catch {}
          try { Marshal.FreeHGlobal(hdrPtrs[i]); } catch {}
          try { Marshal.FreeHGlobal(bufPtrs[i]); } catch {}
        }
        try { waveInClose(hWave); } catch {}
      }
    }
  }

  public static byte[] EncodeWav16k(short[] pcmSamples) {
    if (pcmSamples == null || pcmSamples.Length < 160) return null;
    byte[] raw = new byte[pcmSamples.Length * 2];
    Buffer.BlockCopy(pcmSamples, 0, raw, 0, raw.Length);
    return EncodeWav16k(raw);
  }

  public static byte[] EncodeWav16k(byte[] pcmBytes) {
    const int wavRate = 16000;
    if (pcmBytes == null || pcmBytes.Length < 640) return null;
    byte[] work = new byte[pcmBytes.Length & ~1];
    Buffer.BlockCopy(pcmBytes, 0, work, 0, work.Length);

    int totalSamples = work.Length / 2;
    if (totalSamples > 200) {
      long sum = 0;
      for (int i = 0; i < totalSamples; i++) {
        sum += BitConverter.ToInt16(work, i * 2);
      }
      int dc = (int)(sum / totalSamples);

      int peakAbs = 0;
      for (int i = 0; i < totalSamples; i++) {
        int v = (int)BitConverter.ToInt16(work, i * 2) - dc;
        int av = v < 0 ? -v : v;
        if (av > peakAbs) peakAbs = av;
      }

      // Trim trailing silence (>140ms) with peak-adaptive threshold for quiet ANC headsets
      int trimThresh = Math.Max(30, Math.Min(165, peakAbs / 6));
      int lastActiveIdx = totalSamples - 1;
      for (int i = totalSamples - 1; i >= 0; i--) {
        int v = (int)BitConverter.ToInt16(work, i * 2) - dc;
        if (v > trimThresh || v < -trimThresh) {
          lastActiveIdx = i;
          break;
        }
      }
      int keepTail = lastActiveIdx + ((wavRate * 140) / 1000);
      if (keepTail >= 400 && keepTail < totalSamples) {
        totalSamples = keepTail;
        byte[] trimmed = new byte[totalSamples * 2];
        Buffer.BlockCopy(work, 0, trimmed, 0, trimmed.Length);
        work = trimmed;
      }

      // 256-bin fine-grained 95th-percentile AGC (up to 24x for quiet ANC mics) + 4:1 soft-knee limiter
      int agcMinAmp = Math.Max(28, Math.Min(120, peakAbs / 8));
      int[] hist = new int[256];
      int activeCount = 0;
      for (int i = 0; i < totalSamples; i++) {
        int v = (int)BitConverter.ToInt16(work, i * 2) - dc;
        int av = v < 0 ? -v : v;
        if (av >= agcMinAmp) {
          int bin = av >> 6;
          if (bin > 255) bin = 255;
          hist[bin]++;
          activeCount++;
        }
      }

      if (activeCount >= 160) {
        int targetRank = (activeCount * 95) / 100;
        int acc = 0;
        int p95Bin = 1;
        for (int b = 0; b < 256; b++) {
          acc += hist[b];
          if (acc >= targetRank) { p95Bin = b; break; }
        }
        int p95Amp = Math.Max(64, (p95Bin + 1) * 64);
        double gain = 15500.0 / (double)p95Amp;
        if (gain < 1.0) gain = 1.0;
        else if (gain > 24.0) gain = 24.0;

        for (int i = 0; i < totalSamples; i++) {
          int rawS = (int)BitConverter.ToInt16(work, i * 2) - dc;
          int scaled = (int)Math.Round((double)rawS * gain);
          int sign = scaled < 0 ? -1 : 1;
          int mag = scaled < 0 ? -scaled : scaled;
          if (mag > 26000) {
            mag = 26000 + ((mag - 26000) >> 2);
            if (mag > 32700) mag = 32700;
          }
          int outVal = sign * mag;
          work[i * 2] = (byte)(outVal & 0xFF);
          work[i * 2 + 1] = (byte)((outVal >> 8) & 0xFF);
        }
      }
    }

    using (MemoryStream ms = new MemoryStream(44 + work.Length))
    using (BinaryWriter bw = new BinaryWriter(ms)) {
      bw.Write(Encoding.ASCII.GetBytes("RIFF"));
      bw.Write((uint)(36 + work.Length));
      bw.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
      bw.Write((uint)16);
      bw.Write((ushort)1);
      bw.Write((ushort)1);
      bw.Write((uint)wavRate);
      bw.Write((uint)(wavRate * 2));
      bw.Write((ushort)2);
      bw.Write((ushort)16);
      bw.Write(Encoding.ASCII.GetBytes("data"));
      bw.Write((uint)work.Length);
      bw.Write(work);
      return ms.ToArray();
    }
  }

  public void Dispose() {
    if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
    StopListening();
  }
}

// ============================================================================
// 6. SkydiveHttpJob - Async ThreadPool HTTP/NDJSON with instant socket Abort()
// ============================================================================
public sealed class SkydiveHttpJob {
  private readonly object _reqLock = new object();
  private HttpWebRequest _req;
  private int _done = 0;
  private int _aborted = 0;

  public readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
  public ConcurrentQueue<string> StreamLines { get { return Lines; } }

  public bool Done {
    get { return Interlocked.CompareExchange(ref _done, 0, 0) != 0; }
  }
  public bool Completed { get { return Done; } }

  public bool Aborted {
    get { return Interlocked.CompareExchange(ref _aborted, 0, 0) != 0; }
  }

  public int StatusCode;
  public string Error;
  public string ErrorMessage { get { return Error; } }
  public string Body;
  public byte[] ResponseBytes;
  public string JobKind;
  public object Tag;
  public DateTime StartedUtc;

  public void Abort() {
    Interlocked.Exchange(ref _aborted, 1);
    HttpWebRequest r = null;
    lock (_reqLock) {
      r = _req;
    }
    if (r != null) {
      try { r.Abort(); } catch {}
    }
  }

  public static SkydiveHttpJob StartGet(string url, string token, string origin, int timeoutMs, string jobKind, object tag) {
    List<string> hdrs = new List<string>();
    if (!string.IsNullOrEmpty(token)) { hdrs.Add("X-Skydive-Token"); hdrs.Add(token); }
    if (!string.IsNullOrEmpty(origin)) { hdrs.Add("Origin"); hdrs.Add(origin); }
    return StartRequest("GET", url, null, null, hdrs.ToArray(), timeoutMs, false, jobKind, tag);
  }

  public static SkydiveHttpJob StartPost(
    string jobKind,
    string url,
    string token,
    string origin,
    string contentType,
    string voiceMode,
    byte[] body,
    int timeoutMs,
    object tag,
    string[] extraHeaders,
    bool streamNdjson
  ) {
    List<string> hdrs = new List<string>();
    if (!string.IsNullOrEmpty(token)) { hdrs.Add("X-Skydive-Token"); hdrs.Add(token); }
    if (!string.IsNullOrEmpty(origin)) { hdrs.Add("Origin"); hdrs.Add(origin); }
    if (!string.IsNullOrEmpty(voiceMode)) { hdrs.Add("X-Voice-Mode"); hdrs.Add(voiceMode); }
    if (extraHeaders != null) {
      for (int i = 0; i + 1 < extraHeaders.Length; i += 2) {
        if (!string.IsNullOrEmpty(extraHeaders[i]) && !string.IsNullOrEmpty(extraHeaders[i + 1])) {
          hdrs.Add(extraHeaders[i]);
          hdrs.Add(extraHeaders[i + 1]);
        }
      }
    }
    return StartRequest("POST", url, body, contentType, hdrs.ToArray(), timeoutMs, streamNdjson, jobKind, tag);
  }

  public static SkydiveHttpJob StartRequest(
    string method,
    string url,
    byte[] body,
    string contentType,
    string[] headers,
    int timeoutMs,
    bool streamNdjson,
    string jobKind,
    object tag
  ) {
    SkydiveHttpJob job = new SkydiveHttpJob();
    job.JobKind = jobKind ?? "";
    job.Tag = tag;
    job.StartedUtc = DateTime.UtcNow;

    ThreadPool.QueueUserWorkItem(delegate(object state) {
      try {
        if (job.Aborted) {
          job.Error = "Aborted";
          return;
        }
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.Method = string.IsNullOrEmpty(method) ? "POST" : method;
        int effTimeout = timeoutMs > 0 ? timeoutMs : 30000;
        req.Timeout = effTimeout;
        req.ReadWriteTimeout = effTimeout;
        req.Proxy = null;
        req.KeepAlive = true;
        if (streamNdjson) req.Accept = "application/x-ndjson";
        if (!string.IsNullOrEmpty(contentType)) req.ContentType = contentType;
        if (headers != null) {
          for (int i = 0; i + 1 < headers.Length; i += 2) {
            string k = headers[i];
            string v = headers[i + 1];
            if (string.IsNullOrEmpty(k) || v == null) continue;
            if (string.Equals(k, "Accept", StringComparison.OrdinalIgnoreCase)) req.Accept = v;
            else if (string.Equals(k, "User-Agent", StringComparison.OrdinalIgnoreCase)) req.UserAgent = v;
            else if (string.Equals(k, "Content-Type", StringComparison.OrdinalIgnoreCase)) req.ContentType = v;
            else req.Headers[k] = v;
          }
        }

        lock (job._reqLock) {
          job._req = req;
        }
        if (job.Aborted) {
          try { req.Abort(); } catch {}
          job.Error = "Aborted";
          return;
        }

        if (!string.Equals(req.Method, "GET", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(req.Method, "HEAD", StringComparison.OrdinalIgnoreCase)) {
          byte[] payload = body ?? new byte[0];
          req.ContentLength = payload.Length;
          using (Stream reqStream = req.GetRequestStream()) {
            if (payload.Length > 0) reqStream.Write(payload, 0, payload.Length);
          }
        }

        using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
        using (Stream respStream = resp.GetResponseStream()) {
          job.StatusCode = (int)resp.StatusCode;
          if (streamNdjson && respStream != null) {
            using (StreamReader sr = new StreamReader(respStream, Encoding.UTF8)) {
              StringBuilder all = new StringBuilder();
              string line;
              while (!job.Aborted && (line = sr.ReadLine()) != null) {
                string trimmed = line.Trim();
                if (trimmed.Length > 0) {
                  job.Lines.Enqueue(trimmed);
                  all.AppendLine(trimmed);
                }
              }
              job.Body = all.ToString();
              job.ResponseBytes = Encoding.UTF8.GetBytes(job.Body);
            }
          } else {
            using (MemoryStream ms = new MemoryStream()) {
              if (respStream != null) respStream.CopyTo(ms);
              job.ResponseBytes = ms.ToArray();
              job.Body = Encoding.UTF8.GetString(job.ResponseBytes);
            }
          }
        }
      } catch (WebException wex) {
        if (job.Aborted) {
          job.Error = "Aborted";
        } else {
          try {
            if (wex.Response != null) {
              HttpWebResponse hresp = wex.Response as HttpWebResponse;
              if (hresp != null) job.StatusCode = (int)hresp.StatusCode;
              using (Stream es = wex.Response.GetResponseStream())
              using (MemoryStream ms = new MemoryStream()) {
                if (es != null) es.CopyTo(ms);
                job.ResponseBytes = ms.ToArray();
                job.Body = Encoding.UTF8.GetString(job.ResponseBytes);
              }
            }
          } catch {}
          job.Error = wex.Message;
        }
      } catch (Exception ex) {
        job.Error = job.Aborted ? "Aborted" : ex.Message;
      } finally {
        lock (job._reqLock) {
          job._req = null;
        }
        Interlocked.Exchange(ref job._done, 1);
      }
    });

    return job;
  }
}

// ============================================================================
// 7. SkydiveHudDisplayGuard - Verified WDA_EXCLUDEFROMCAPTURE + DwmFlush
// ============================================================================
public static class SkydiveHudDisplayGuard {
  private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);

  [DllImport("dwmapi.dll")]
  private static extern int DwmFlush();

  public static bool ApplyExcludeFromCapture(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    try {
      if (!SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)) return false;
      uint actual = 0;
      if (!GetWindowDisplayAffinity(hwnd, out actual)) return false;
      return actual == WDA_EXCLUDEFROMCAPTURE;
    } catch {
      return false;
    }
  }

  public static bool IsExcludedFromCapture(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    try {
      uint actual = 0;
      if (!GetWindowDisplayAffinity(hwnd, out actual)) return false;
      return actual == WDA_EXCLUDEFROMCAPTURE;
    } catch {
      return false;
    }
  }

  public static void FlushDwm() {
    try {
      DwmFlush();
    } catch {}
  }
}

// ============================================================================
// 8. SkydiveCanvasOverlay - Persistent 32-bit DIB + UpdateLayeredWindowIndirect
// ============================================================================
public sealed class SkydiveCanvasOverlay : Form {
  private const int WS_POPUP = unchecked((int)0x80000000);
  private const int WS_EX_TOPMOST = 0x00000008;
  private const int WS_EX_TRANSPARENT = 0x00000020;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const int WS_EX_LAYERED = 0x00080000;
  private const int WS_EX_NOACTIVATE = 0x08000000;
  private const int WM_NCHITTEST = 0x0084;
  private const int WM_MOUSEACTIVATE = 0x0021;
  private const int HTTRANSPARENT = -1;
  private const int MA_NOACTIVATE = 3;
  private const byte AC_SRC_OVER = 0x00;
  private const byte AC_SRC_ALPHA = 0x01;
  private const uint ULW_ALPHA = 0x00000002;

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int x;
    public int y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SIZE {
    public int cx;
    public int cy;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int left;
    public int top;
    public int right;
    public int bottom;
  }

  [StructLayout(LayoutKind.Sequential, Pack = 1)]
  private struct BLENDFUNCTION {
    public byte BlendOp;
    public byte BlendFlags;
    public byte SourceConstantAlpha;
    public byte AlphaFormat;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct UPDATELAYEREDWINDOWINFO {
    public uint cbSize;
    public IntPtr hdcDst;
    public IntPtr pptDst;
    public IntPtr psize;
    public IntPtr hdcSrc;
    public IntPtr pptSrc;
    public uint crKey;
    public IntPtr pblend;
    public uint dwFlags;
    public IntPtr prcDirty;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BITMAPINFOHEADER {
    public uint biSize;
    public int biWidth;
    public int biHeight;
    public ushort biPlanes;
    public ushort biBitCount;
    public uint biCompression;
    public uint biSizeImage;
    public int biXPelsPerMeter;
    public int biYPelsPerMeter;
    public uint biClrUsed;
    public uint biClrImportant;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BITMAPINFO {
    public BITMAPINFOHEADER bmiHeader;
    public uint bmiColors;
  }

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool UpdateLayeredWindowIndirect(IntPtr hwnd, ref UPDATELAYEREDWINDOWINFO pULWInfo);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, uint crKey, ref BLENDFUNCTION pblend, uint dwFlags);

  [DllImport("user32.dll")]
  private static extern IntPtr GetDC(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteDC(IntPtr hdc);

  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint iUsage, out IntPtr ppvBits, IntPtr hSection, uint dwOffset);

  [DllImport("gdi32.dll")]
  private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteObject(IntPtr hObject);

  private sealed class ClickRipple {
    public int X;
    public int Y;
    public string Label;
    public long StartMs;
    public int DurationMs;
  }

  private sealed class TargetArrow {
    public int FromX;
    public int FromY;
    public int ToX;
    public int ToY;
    public long StartMs;
    public int DurationMs;
  }

  private sealed class AnnotationBox {
    public Rectangle Bounds;
    public string Label;
    public Color Color;
  }

  private readonly Stopwatch _clock = Stopwatch.StartNew();
  private readonly List<ClickRipple> _ripples = new List<ClickRipple>();
  private readonly List<TargetArrow> _arrows = new List<TargetArrow>();
  private readonly List<AnnotationBox> _annotations = new List<AnnotationBox>();
  private readonly System.Windows.Forms.Timer _animTimer;

  private int _virtLeft;
  private int _virtTop;
  private int _virtWidth;
  private int _virtHeight;

  private IntPtr _memDc = IntPtr.Zero;
  private IntPtr _hBitmap = IntPtr.Zero;
  private IntPtr _oldBitmap = IntPtr.Zero;
  private IntPtr _dibBits = IntPtr.Zero;
  private Bitmap _dibWrapper = null;
  private Rectangle _prevDrawnRect = Rectangle.Empty;
  private bool _surfaceInitialized = false;
  private bool _hiddenForCapture = false;

  public bool IsCaptureExcluded { get; private set; }

  public SkydiveCanvasOverlay() {
    this.FormBorderStyle = FormBorderStyle.None;
    this.ShowInTaskbar = false;
    this.TopMost = true;
    this.StartPosition = FormStartPosition.Manual;

    Rectangle vs = SystemInformation.VirtualScreen;
    _virtLeft = vs.Left;
    _virtTop = vs.Top;
    _virtWidth = Math.Max(320, vs.Width);
    _virtHeight = Math.Max(240, vs.Height);
    this.Bounds = new Rectangle(_virtLeft, _virtTop, _virtWidth, _virtHeight);

    _animTimer = new System.Windows.Forms.Timer();
    _animTimer.Interval = 33;
    _animTimer.Tick += delegate(object s, EventArgs e) { RenderAndCommit(false); };
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.Style = WS_POPUP;
      cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
      return cp;
    }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    IsCaptureExcluded = SkydiveHudDisplayGuard.ApplyExcludeFromCapture(this.Handle);
    EnsureDibSurface();
    RenderAndCommit(true);
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_NCHITTEST) {
      m.Result = new IntPtr(HTTRANSPARENT);
      return;
    }
    if (m.Msg == WM_MOUSEACTIVATE) {
      m.Result = new IntPtr(MA_NOACTIVATE);
      return;
    }
    base.WndProc(ref m);
  }

  private void EnsureDibSurface() {
    if (_memDc != IntPtr.Zero && _dibWrapper != null) return;
    IntPtr screenDc = GetDC(IntPtr.Zero);
    try {
      _memDc = CreateCompatibleDC(screenDc);
      BITMAPINFO bmi = new BITMAPINFO();
      bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
      bmi.bmiHeader.biWidth = _virtWidth;
      bmi.bmiHeader.biHeight = -_virtHeight; // top-down 32-bit BGRA
      bmi.bmiHeader.biPlanes = 1;
      bmi.bmiHeader.biBitCount = 32;
      bmi.bmiHeader.biCompression = 0; // BI_RGB

      _hBitmap = CreateDIBSection(screenDc, ref bmi, 0, out _dibBits, IntPtr.Zero, 0);
      if (_hBitmap != IntPtr.Zero && _dibBits != IntPtr.Zero) {
        _oldBitmap = SelectObject(_memDc, _hBitmap);
        _dibWrapper = new Bitmap(_virtWidth, _virtHeight, _virtWidth * 4, PixelFormat.Format32bppPArgb, _dibBits);
        ClearDibRect(new Rectangle(0, 0, _virtWidth, _virtHeight));
        _surfaceInitialized = true;
      }
    } finally {
      ReleaseDC(IntPtr.Zero, screenDc);
    }
  }

  private unsafe void ClearDibRect(Rectangle rc) {
    if (_dibBits == IntPtr.Zero) return;
    Rectangle clip = Rectangle.Intersect(rc, new Rectangle(0, 0, _virtWidth, _virtHeight));
    if (clip.Width <= 0 || clip.Height <= 0) return;
    int* basePtr = (int*)_dibBits.ToPointer();
    int w = _virtWidth;
    for (int y = clip.Top; y < clip.Bottom; y++) {
      int* row = basePtr + y * w + clip.Left;
      for (int x = 0; x < clip.Width; x++) {
        row[x] = 0;
      }
    }
  }

  private void DispatchUi(Action action) {
    if (this.IsDisposed || !this.IsHandleCreated) return;
    if (this.InvokeRequired) {
      try { this.BeginInvoke(action); } catch {}
    } else {
      action();
    }
  }

  public void ShowClickRipple(int x, int y, string label) {
    DispatchUi(delegate {
      ClickRipple r = new ClickRipple();
      r.X = x - _virtLeft;
      r.Y = y - _virtTop;
      r.Label = label ?? "";
      r.StartMs = _clock.ElapsedMilliseconds;
      r.DurationMs = 700;
      _ripples.Add(r);
      if (!_animTimer.Enabled) _animTimer.Start();
      RenderAndCommit(false);
    });
  }

  public void ShowTargetArrow(int fromX, int fromY, int toX, int toY) {
    DispatchUi(delegate {
      TargetArrow a = new TargetArrow();
      a.FromX = fromX - _virtLeft;
      a.FromY = fromY - _virtTop;
      a.ToX = toX - _virtLeft;
      a.ToY = toY - _virtTop;
      a.StartMs = _clock.ElapsedMilliseconds;
      a.DurationMs = 900;
      _arrows.Add(a);
      if (!_animTimer.Enabled) _animTimer.Start();
      RenderAndCommit(false);
    });
  }

  public void SetAnnotations(string jsonOrRects) {
    DispatchUi(delegate {
      _annotations.Clear();
      if (!string.IsNullOrWhiteSpace(jsonOrRects)) {
        ParseAnnotationsInto(jsonOrRects.Trim(), _annotations);
      }
      RenderAndCommit(false);
    });
  }

  public void ClearAnnotations() {
    DispatchUi(delegate {
      _annotations.Clear();
      RenderAndCommit(false);
    });
  }

  public void HideForCapture() {
    if (IsCaptureExcluded) return;
    DispatchUi(delegate {
      if (this.Visible) {
        _hiddenForCapture = true;
        this.Visible = false;
        SkydiveHudDisplayGuard.FlushDwm();
      }
    });
  }

  public void RestoreAfterCapture() {
    if (IsCaptureExcluded) return;
    DispatchUi(delegate {
      if (_hiddenForCapture) {
        _hiddenForCapture = false;
        this.Visible = true;
      }
    });
  }

  private void ParseAnnotationsInto(string input, List<AnnotationBox> target) {
    Color defaultColor = Color.FromArgb(235, 56, 189, 248);
    if (input.StartsWith("[") || input.StartsWith("{")) {
      try {
        JavaScriptSerializer js = new JavaScriptSerializer();
        object parsed = js.DeserializeObject(input);
        object[] items = null;
        if (parsed is object[]) {
          items = (object[])parsed;
        } else if (parsed is Dictionary<string, object>) {
          Dictionary<string, object> root = (Dictionary<string, object>)parsed;
          if (root.ContainsKey("annotations") && root["annotations"] is object[]) {
            items = (object[])root["annotations"];
          } else if (root.ContainsKey("rects") && root["rects"] is object[]) {
            items = (object[])root["rects"];
          } else {
            items = new object[] { root };
          }
        }
        if (items != null) {
          for (int i = 0; i < items.Length; i++) {
            Dictionary<string, object> d = items[i] as Dictionary<string, object>;
            if (d == null) continue;
            double dx = ReadDouble(d, "x", 0.0);
            double dy = ReadDouble(d, "y", 0.0);
            double dw = ReadDouble(d, "w", ReadDouble(d, "width", 80.0));
            double dh = ReadDouble(d, "h", ReadDouble(d, "height", 36.0));
            string lbl = d.ContainsKey("label") && d["label"] != null ? d["label"].ToString() : "";
            string colStr = d.ContainsKey("color") && d["color"] != null ? d["color"].ToString() : "";
            Rectangle rc = NormalizeAnnotationRect(dx, dy, dw, dh);
            AnnotationBox box = new AnnotationBox();
            box.Bounds = rc;
            box.Label = lbl;
            box.Color = ParseHexColor(colStr, defaultColor);
            target.Add(box);
          }
        }
        return;
      } catch {}
    }

    // Fallback plain format: "x,y,w,h,label;..."
    string[] lines = input.Split(new char[] { ';', '\n' }, StringSplitOptions.RemoveEmptyEntries);
    for (int i = 0; i < lines.Length; i++) {
      string[] parts = lines[i].Trim().Split(',');
      if (parts.Length < 4) continue;
      double dx, dy, dw, dh;
      if (double.TryParse(parts[0].Trim(), out dx) &&
          double.TryParse(parts[1].Trim(), out dy) &&
          double.TryParse(parts[2].Trim(), out dw) &&
          double.TryParse(parts[3].Trim(), out dh)) {
        AnnotationBox box = new AnnotationBox();
        box.Bounds = NormalizeAnnotationRect(dx, dy, dw, dh);
        box.Label = parts.Length >= 5 ? parts[4].Trim() : "";
        box.Color = defaultColor;
        target.Add(box);
      }
    }
  }

  private Rectangle NormalizeAnnotationRect(double x, double y, double w, double h) {
    int rx, ry, rw, rh;
    if (x >= 0.0 && x <= 1.0 && y >= 0.0 && y <= 1.0 && w > 0.0 && w <= 1.0 && h > 0.0 && h <= 1.0) {
      rx = (int)Math.Round(x * _virtWidth);
      ry = (int)Math.Round(y * _virtHeight);
      rw = Math.Max(8, (int)Math.Round(w * _virtWidth));
      rh = Math.Max(8, (int)Math.Round(h * _virtHeight));
    } else {
      rx = (int)Math.Round(x) - _virtLeft;
      ry = (int)Math.Round(y) - _virtTop;
      rw = Math.Max(8, (int)Math.Round(w));
      rh = Math.Max(8, (int)Math.Round(h));
    }
    return new Rectangle(rx, ry, rw, rh);
  }

  private static double ReadDouble(Dictionary<string, object> d, string key, double fallback) {
    if (!d.ContainsKey(key) || d[key] == null) return fallback;
    try { return Convert.ToDouble(d[key]); } catch { return fallback; }
  }

  private static Color ParseHexColor(string hex, Color fallback) {
    if (string.IsNullOrWhiteSpace(hex)) return fallback;
    try {
      Color c = ColorTranslator.FromHtml(hex.Trim());
      return Color.FromArgb(235, c.R, c.G, c.B);
    } catch {
      return fallback;
    }
  }

  private static Rectangle UnionNonEmpty(Rectangle a, Rectangle b) {
    if (a.IsEmpty) return b;
    if (b.IsEmpty) return a;
    return Rectangle.Union(a, b);
  }

  private void RenderAndCommit(bool fullInit) {
    if (!_surfaceInitialized || _dibWrapper == null || _memDc == IntPtr.Zero || !this.IsHandleCreated) return;

    long now = _clock.ElapsedMilliseconds;
    for (int i = _ripples.Count - 1; i >= 0; i--) {
      if (now - _ripples[i].StartMs >= _ripples[i].DurationMs) _ripples.RemoveAt(i);
    }
    for (int i = _arrows.Count - 1; i >= 0; i--) {
      if (now - _arrows[i].StartMs >= _arrows[i].DurationMs) _arrows.RemoveAt(i);
    }

    if (_ripples.Count == 0 && _arrows.Count == 0 && _animTimer.Enabled) {
      _animTimer.Stop();
    }

    // Clear only previously drawn dirty region
    if (!_prevDrawnRect.IsEmpty) {
      ClearDibRect(_prevDrawnRect);
    }

    Rectangle currBounds = Rectangle.Empty;

    using (Graphics g = Graphics.FromImage(_dibWrapper)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

      // 1. Annotations
      using (Font lblFont = new Font("Segoe UI", 10f, FontStyle.Bold, GraphicsUnit.Pixel)) {
        for (int i = 0; i < _annotations.Count; i++) {
          AnnotationBox ab = _annotations[i];
          using (Pen p = new Pen(ab.Color, 2.5f))
          using (SolidBrush fill = new SolidBrush(Color.FromArgb(28, ab.Color.R, ab.Color.G, ab.Color.B))) {
            g.FillRectangle(fill, ab.Bounds);
            g.DrawRectangle(p, ab.Bounds);
          }
          Rectangle itemRect = Rectangle.Inflate(ab.Bounds, 6, 6);
          if (!string.IsNullOrEmpty(ab.Label)) {
            SizeF sz = g.MeasureString(ab.Label, lblFont);
            int lw = (int)Math.Ceiling(sz.Width) + 10;
            int lh = (int)Math.Ceiling(sz.Height) + 4;
            int lx = Math.Max(2, Math.Min(_virtWidth - lw - 2, ab.Bounds.Left));
            int ly = Math.Max(2, ab.Bounds.Top - lh - 2);
            Rectangle badge = new Rectangle(lx, ly, lw, lh);
            using (SolidBrush bg = new SolidBrush(Color.FromArgb(230, 15, 23, 42)))
            using (SolidBrush fg = new SolidBrush(Color.White))
            using (Pen bp = new Pen(ab.Color, 1f)) {
              g.FillRectangle(bg, badge);
              g.DrawRectangle(bp, badge);
              g.DrawString(ab.Label, lblFont, fg, lx + 4, ly + 2);
            }
            itemRect = Rectangle.Union(itemRect, Rectangle.Inflate(badge, 4, 4));
          }
          currBounds = UnionNonEmpty(currBounds, itemRect);
        }
      }

      // 2. Target Arrows
      for (int i = 0; i < _arrows.Count; i++) {
        TargetArrow a = _arrows[i];
        float t = Math.Max(0f, Math.Min(1f, (float)(now - a.StartMs) / (float)a.DurationMs));
        int alpha = (int)Math.Round(235.0 * (1.0 - t * t));
        if (alpha < 10) continue;
        using (Pen p = new Pen(Color.FromArgb(alpha, 245, 158, 11), 3f)) {
          p.EndCap = LineCap.ArrowAnchor;
          p.CustomEndCap = new AdjustableArrowCap(5f, 6f, true);
          g.DrawLine(p, a.FromX, a.FromY, a.ToX, a.ToY);
        }
        int minX = Math.Min(a.FromX, a.ToX) - 20;
        int minY = Math.Min(a.FromY, a.ToY) - 20;
        int maxX = Math.Max(a.FromX, a.ToX) + 20;
        int maxY = Math.Max(a.FromY, a.ToY) + 20;
        currBounds = UnionNonEmpty(currBounds, new Rectangle(minX, minY, maxX - minX, maxY - minY));
      }

      // 3. Click Ripples
      using (Font rFont = new Font("Segoe UI", 10f, FontStyle.Bold, GraphicsUnit.Pixel)) {
        for (int i = 0; i < _ripples.Count; i++) {
          ClickRipple r = _ripples[i];
          float t = Math.Max(0f, Math.Min(1f, (float)(now - r.StartMs) / (float)r.DurationMs));
          int alpha = (int)Math.Round(240.0 * (1.0 - t));
          if (alpha < 8) continue;
          float rad = 10f + 34f * t;
          using (Pen outer = new Pen(Color.FromArgb(alpha, 56, 189, 248), 2.5f))
          using (SolidBrush dot = new SolidBrush(Color.FromArgb(alpha, 244, 63, 94))) {
            g.DrawEllipse(outer, r.X - rad, r.Y - rad, rad * 2f, rad * 2f);
            g.FillEllipse(dot, r.X - 4f, r.Y - 4f, 8f, 8f);
          }
          Rectangle rr = new Rectangle(r.X - 50, r.Y - 50, 100, 100);
          if (!string.IsNullOrEmpty(r.Label)) {
            SizeF sz = g.MeasureString(r.Label, rFont);
            int lw = (int)Math.Ceiling(sz.Width) + 8;
            int lh = (int)Math.Ceiling(sz.Height) + 4;
            Rectangle badge = new Rectangle(r.X + 12, r.Y - 14, lw, lh);
            using (SolidBrush bg = new SolidBrush(Color.FromArgb(Math.Min(220, alpha), 15, 23, 42)))
            using (SolidBrush fg = new SolidBrush(Color.FromArgb(alpha, 255, 255, 255))) {
              g.FillRectangle(bg, badge);
              g.DrawString(r.Label, rFont, fg, badge.Left + 4, badge.Top + 2);
            }
            rr = Rectangle.Union(rr, Rectangle.Inflate(badge, 4, 4));
          }
          currBounds = UnionNonEmpty(currBounds, rr);
        }
      }
    }

    Rectangle dirty = fullInit
      ? new Rectangle(0, 0, _virtWidth, _virtHeight)
      : UnionNonEmpty(_prevDrawnRect, currBounds);

    dirty = Rectangle.Intersect(dirty, new Rectangle(0, 0, _virtWidth, _virtHeight));
    _prevDrawnRect = Rectangle.Intersect(currBounds, new Rectangle(0, 0, _virtWidth, _virtHeight));

    if (dirty.Width <= 0 || dirty.Height <= 0) return;

    CommitDirtyRect(dirty);
  }

  private unsafe void CommitDirtyRect(Rectangle dirty) {
    IntPtr screenDc = GetDC(IntPtr.Zero);
    try {
      POINT ptDst = new POINT();
      ptDst.x = _virtLeft;
      ptDst.y = _virtTop;
      SIZE sz = new SIZE();
      sz.cx = _virtWidth;
      sz.cy = _virtHeight;
      POINT ptSrc = new POINT();
      ptSrc.x = 0;
      ptSrc.y = 0;
      BLENDFUNCTION blend = new BLENDFUNCTION();
      blend.BlendOp = AC_SRC_OVER;
      blend.BlendFlags = 0;
      blend.SourceConstantAlpha = 255;
      blend.AlphaFormat = AC_SRC_ALPHA;
      RECT rcDirty = new RECT();
      rcDirty.left = dirty.Left;
      rcDirty.top = dirty.Top;
      rcDirty.right = dirty.Right;
      rcDirty.bottom = dirty.Bottom;

      UPDATELAYEREDWINDOWINFO info = new UPDATELAYEREDWINDOWINFO();
      info.cbSize = (uint)Marshal.SizeOf(typeof(UPDATELAYEREDWINDOWINFO));
      info.hdcDst = screenDc;
      info.pptDst = new IntPtr(&ptDst);
      info.psize = new IntPtr(&sz);
      info.hdcSrc = _memDc;
      info.pptSrc = new IntPtr(&ptSrc);
      info.crKey = 0;
      info.pblend = new IntPtr(&blend);
      info.dwFlags = ULW_ALPHA;
      info.prcDirty = new IntPtr(&rcDirty);

      if (!UpdateLayeredWindowIndirect(this.Handle, ref info)) {
        UpdateLayeredWindow(this.Handle, screenDc, ref ptDst, ref sz, _memDc, ref ptSrc, 0, ref blend, ULW_ALPHA);
      }
    } finally {
      ReleaseDC(IntPtr.Zero, screenDc);
    }
  }

  protected override void Dispose(bool disposing) {
    if (disposing) {
      if (_animTimer != null) {
        try { _animTimer.Stop(); _animTimer.Dispose(); } catch {}
      }
      if (_dibWrapper != null) {
        try { _dibWrapper.Dispose(); } catch {}
        _dibWrapper = null;
      }
    }
    if (_memDc != IntPtr.Zero) {
      if (_oldBitmap != IntPtr.Zero) {
        try { SelectObject(_memDc, _oldBitmap); } catch {}
        _oldBitmap = IntPtr.Zero;
      }
      if (_hBitmap != IntPtr.Zero) {
        try { DeleteObject(_hBitmap); } catch {}
        _hBitmap = IntPtr.Zero;
      }
      try { DeleteDC(_memDc); } catch {}
      _memDc = IntPtr.Zero;
    }
    _dibBits = IntPtr.Zero;
    base.Dispose(disposing);
  }
}

// ============================================================================
// 9. SkydiveHudPill - 6-state Companion Pill + Auto-Tuck + Confirm Card Guard
// ============================================================================
public enum SkydiveCompanionState {
  Idle = 0,
  Listening = 1,
  Thinking = 2,
  Acting = 3,
  Confirm = 4,
  Done = 5
}

public sealed class SkydiveHudPill : Form {
  private const int WS_EX_TOPMOST = 0x00000008;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const int WS_EX_NOACTIVATE = 0x08000000;
  private const int WM_MOUSEACTIVATE = 0x0021;
  private const int MA_NOACTIVATE = 3;
  private const int LayoutSettleMs = 250;
  private const int AutoTuckDelayMs = 10000;
  private const uint SkydiveSyntheticMarker = 0x534B5944;
  private const uint DeskDiveSyntheticMarker = 0x44445645;

  [DllImport("user32.dll")]
  private static extern uint InSendMessageEx(IntPtr lpReserved);

  [DllImport("user32.dll")]
  private static extern IntPtr GetMessageExtraInfo();

  private readonly Stopwatch _clock = Stopwatch.StartNew();
  private readonly System.Windows.Forms.Timer _idleTuckTimer;
  private readonly System.Windows.Forms.Timer _settleRepaintTimer;

  private SkydiveCompanionState _state = SkydiveCompanionState.Idle;
  private string _statusText = "Skydive Ready";
  private bool _tucked = false;
  private bool _hovered = false;

  // Confirm card & anti-clickjacking state
  private bool _confirmActive = false;
  private string _presentationId = null;
  private string _confirmSummary = "";
  private Action<bool> _confirmCallback = null;
  private long _confirmPresentedMs = 0;
  private Rectangle _stopBtnRect = Rectangle.Empty;
  private Rectangle _priorStopRect = Rectangle.Empty;
  private Rectangle _confirmBtnRect = Rectangle.Empty;
  private Rectangle _cancelBtnRect = Rectangle.Empty;
  private int _mouseDownTarget = 0; // 1=stop, 2=confirm, 3=cancel

  public bool IsCaptureExcluded { get; private set; }
  public SkydiveCompanionState CompanionState { get { return _state; } }
  public bool IsConfirmActive { get { return _confirmActive; } }
  public bool IsTucked { get { return _tucked; } }
  public string ActivePresentationId { get { return _presentationId; } }
  public Func<int, int, bool> PhysicalClickVerifier;
  public event Action OnStopClicked;

  public SkydiveHudPill() {
    this.FormBorderStyle = FormBorderStyle.None;
    this.ShowInTaskbar = false;
    this.TopMost = true;
    this.StartPosition = FormStartPosition.Manual;
    this.DoubleBuffered = true;
    this.BackColor = Color.FromArgb(17, 24, 39);
    this.Size = new Size(290, 44);
    PositionPill(false);

    _idleTuckTimer = new System.Windows.Forms.Timer();
    _idleTuckTimer.Interval = AutoTuckDelayMs;
    _idleTuckTimer.Tick += delegate(object s, EventArgs e) {
      _idleTuckTimer.Stop();
      if (_state == SkydiveCompanionState.Idle && !_hovered && !_confirmActive) {
        _tucked = true;
        PositionPill(true);
        this.Invalidate();
      }
    };

    _settleRepaintTimer = new System.Windows.Forms.Timer();
    _settleRepaintTimer.Interval = 50;
    _settleRepaintTimer.Tick += delegate(object s, EventArgs e) {
      if (!_confirmActive) {
        _settleRepaintTimer.Stop();
        return;
      }
      if (_clock.ElapsedMilliseconds - _confirmPresentedMs >= LayoutSettleMs) {
        _settleRepaintTimer.Stop();
      }
      this.Invalidate();
    };
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
      return cp;
    }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    IsCaptureExcluded = SkydiveHudDisplayGuard.ApplyExcludeFromCapture(this.Handle);
    ApplyRoundedRegion();
    if (_state == SkydiveCompanionState.Idle) _idleTuckTimer.Start();
  }

  protected override void OnSizeChanged(EventArgs e) {
    base.OnSizeChanged(e);
    ApplyRoundedRegion();
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_MOUSEACTIVATE) {
      m.Result = new IntPtr(MA_NOACTIVATE);
      return;
    }
    base.WndProc(ref m);
  }

  private void ApplyRoundedRegion() {
    if (!this.IsHandleCreated || this.Width <= 4 || this.Height <= 4) return;
    int r = _confirmActive ? 12 : 18;
    using (GraphicsPath path = CreateRoundRectPath(new Rectangle(0, 0, this.Width, this.Height), r)) {
      Region old = this.Region;
      this.Region = new Region(path);
      if (old != null) old.Dispose();
    }
  }

  private static GraphicsPath CreateRoundRectPath(Rectangle rc, int radius) {
    GraphicsPath path = new GraphicsPath();
    int d = radius * 2;
    path.AddArc(rc.Left, rc.Top, d, d, 180, 90);
    path.AddArc(rc.Right - d, rc.Top, d, d, 270, 90);
    path.AddArc(rc.Right - d, rc.Bottom - d, d, d, 0, 90);
    path.AddArc(rc.Left, rc.Bottom - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }

  private void PositionPill(bool tucked) {
    Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1920, 1080);
    int w = _confirmActive ? 360 : 290;
    int h = _confirmActive ? 132 : 44;
    if (this.Width != w || this.Height != h) {
      this.Size = new Size(w, h);
    }
    int x = tucked ? (wa.Right - 14) : (wa.Right - w - 18);
    int y = wa.Top + 18;
    this.Location = new Point(x, y);
  }

  private void DispatchUi(Action action) {
    if (this.IsDisposed) return;
    if (this.IsHandleCreated && this.InvokeRequired) {
      try { this.BeginInvoke(action); } catch {}
    } else {
      action();
    }
  }

  public void SetState(string stateName, string statusText) {
    SkydiveCompanionState parsed = ParseState(stateName);
    SetState(parsed, statusText);
  }

  public void SetState(SkydiveCompanionState state, string statusText) {
    DispatchUi(delegate {
      if (state != SkydiveCompanionState.Confirm && _confirmActive) {
        ResolveConfirmInternal(false);
      }
      _state = state;
      if (statusText != null) _statusText = statusText;

      if (state == SkydiveCompanionState.Idle) {
        _idleTuckTimer.Stop();
        _idleTuckTimer.Start();
      } else {
        _idleTuckTimer.Stop();
        if (_tucked) {
          _tucked = false;
          PositionPill(false);
        }
      }
      this.Invalidate();
    });
  }

  public void SetStatusText(string text) {
    DispatchUi(delegate {
      _statusText = text ?? "";
      this.Invalidate();
    });
  }

  public void ShowConfirmCard(string presentationId, string summary, Action<bool> onDecision) {
    DispatchUi(delegate {
      // Remember prior Stop button screen-relative rect before layout shift
      _priorStopRect = _stopBtnRect;
      if (_confirmActive && _confirmCallback != null) {
        Action<bool> prev = _confirmCallback;
        _confirmCallback = null;
        try { prev(false); } catch {}
      }

      _idleTuckTimer.Stop();
      _tucked = false;
      _confirmActive = true;
      _state = SkydiveCompanionState.Confirm;
      _presentationId = presentationId ?? Guid.NewGuid().ToString("N");
      _confirmSummary = string.IsNullOrEmpty(summary) ? "Confirm destructive action?" : summary;
      _confirmCallback = onDecision;
      _confirmPresentedMs = _clock.ElapsedMilliseconds;
      _mouseDownTarget = 0;

      PositionPill(false);
      if (!this.Visible) this.Show();
      _settleRepaintTimer.Start();
      this.Invalidate();
    });
  }

  public void CancelConfirmCard() {
    DispatchUi(delegate {
      ResolveConfirmInternal(false);
    });
  }

  public bool ApproveByPhysicalKey() {
    if (!_confirmActive) return false;
    long elapsed = _clock.ElapsedMilliseconds - _confirmPresentedMs;
    if (elapsed < LayoutSettleMs) return false;
    DispatchUi(delegate {
      if (_confirmActive && (_clock.ElapsedMilliseconds - _confirmPresentedMs) >= LayoutSettleMs) {
        ResolveConfirmInternal(true);
      }
    });
    return true;
  }

  private void ResolveConfirmInternal(bool approved) {
    if (!_confirmActive) return;
    Action<bool> cb = _confirmCallback;
    _confirmCallback = null;
    _confirmActive = false;
    _presentationId = null;
    _settleRepaintTimer.Stop();
    _state = approved ? SkydiveCompanionState.Acting : SkydiveCompanionState.Idle;
    PositionPill(false);
    if (_state == SkydiveCompanionState.Idle) _idleTuckTimer.Start();
    this.Invalidate();
    if (cb != null) {
      ThreadPool.QueueUserWorkItem(delegate(object st) {
        try { cb((bool)st); } catch {}
      }, approved);
    }
  }

  private bool IsSyntheticClick(Point clientPt) {
    if (InSendMessageEx(IntPtr.Zero) != 0) return true;
    ulong extra = unchecked((ulong)GetMessageExtraInfo().ToInt64());
    if (extra == SkydiveSyntheticMarker || extra == DeskDiveSyntheticMarker) return true;
    Func<int, int, bool> verifier = PhysicalClickVerifier;
    if (verifier != null) {
      Point scr = this.PointToScreen(clientPt);
      try {
        if (!verifier(scr.X, scr.Y)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  protected override void OnMouseEnter(EventArgs e) {
    base.OnMouseEnter(e);
    _hovered = true;
    if (_tucked) {
      _tucked = false;
      PositionPill(false);
      this.Invalidate();
    }
  }

  protected override void OnMouseLeave(EventArgs e) {
    base.OnMouseLeave(e);
    _hovered = false;
    if (_state == SkydiveCompanionState.Idle && !_confirmActive) {
      _idleTuckTimer.Stop();
      _idleTuckTimer.Start();
    }
  }

  protected override void OnMouseDown(MouseEventArgs e) {
    base.OnMouseDown(e);
    if (e.Button != MouseButtons.Left) return;
    if (IsSyntheticClick(e.Location)) {
      _mouseDownTarget = 0;
      return;
    }

    if (_confirmActive) {
      bool armed = (_clock.ElapsedMilliseconds - _confirmPresentedMs) >= LayoutSettleMs;
      if (!_priorStopRect.IsEmpty && _priorStopRect.Contains(e.Location) && !armed) {
        _mouseDownTarget = 3; // Frantic stop click during settle -> cancel
        return;
      }
      if (_cancelBtnRect.Contains(e.Location)) {
        _mouseDownTarget = 3;
        return;
      }
      if (armed && _confirmBtnRect.Contains(e.Location)) {
        _mouseDownTarget = 2;
        return;
      }
      _mouseDownTarget = 0;
      return;
    }

    if (!_stopBtnRect.IsEmpty && _stopBtnRect.Contains(e.Location)) {
      _mouseDownTarget = 1;
    } else {
      _mouseDownTarget = 0;
    }
  }

  protected override void OnMouseUp(MouseEventArgs e) {
    base.OnMouseUp(e);
    if (e.Button != MouseButtons.Left) return;
    int target = _mouseDownTarget;
    _mouseDownTarget = 0;
    if (target == 0 || IsSyntheticClick(e.Location)) return;

    if (_confirmActive) {
      if (target == 3) {
        ResolveConfirmInternal(false);
      } else if (target == 2 && _confirmBtnRect.Contains(e.Location)) {
        if ((_clock.ElapsedMilliseconds - _confirmPresentedMs) >= LayoutSettleMs) {
          ResolveConfirmInternal(true);
        }
      }
      return;
    }

    if (target == 1 && !_stopBtnRect.IsEmpty && _stopBtnRect.Contains(e.Location)) {
      Action h = OnStopClicked;
      if (h != null) {
        try { h(); } catch {}
      }
    }
  }

  private static SkydiveCompanionState ParseState(string name) {
    if (string.IsNullOrWhiteSpace(name)) return SkydiveCompanionState.Idle;
    string n = name.Trim().ToLowerInvariant();
    if (n == "listening") return SkydiveCompanionState.Listening;
    if (n == "thinking") return SkydiveCompanionState.Thinking;
    if (n == "acting") return SkydiveCompanionState.Acting;
    if (n == "confirm") return SkydiveCompanionState.Confirm;
    if (n == "done") return SkydiveCompanionState.Done;
    return SkydiveCompanionState.Idle;
  }

  private static Color GetAccentColor(SkydiveCompanionState st) {
    switch (st) {
      case SkydiveCompanionState.Listening: return Color.FromArgb(16, 185, 129);
      case SkydiveCompanionState.Thinking: return Color.FromArgb(56, 189, 248);
      case SkydiveCompanionState.Acting: return Color.FromArgb(245, 158, 11);
      case SkydiveCompanionState.Confirm: return Color.FromArgb(239, 68, 68);
      case SkydiveCompanionState.Done: return Color.FromArgb(20, 184, 166);
      default: return Color.FromArgb(100, 116, 139);
    }
  }

  protected override void OnPaint(PaintEventArgs e) {
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

    Color accent = GetAccentColor(_state);
    Rectangle full = new Rectangle(0, 0, this.Width - 1, this.Height - 1);

    using (SolidBrush bg = new SolidBrush(Color.FromArgb(17, 24, 39)))
    using (Pen border = new Pen(accent, 1.8f)) {
      g.FillRectangle(bg, full);
      using (GraphicsPath path = CreateRoundRectPath(new Rectangle(1, 1, this.Width - 3, this.Height - 3), _confirmActive ? 11 : 17)) {
        g.DrawPath(border, path);
      }
    }

    if (_tucked && !_confirmActive) {
      using (SolidBrush tab = new SolidBrush(accent)) {
        g.FillRectangle(tab, 3, 10, 6, this.Height - 20);
      }
      _stopBtnRect = Rectangle.Empty;
      return;
    }

    if (_confirmActive) {
      bool armed = (_clock.ElapsedMilliseconds - _confirmPresentedMs) >= LayoutSettleMs;
      using (Font hdrFont = new Font("Segoe UI", 9.5f, FontStyle.Bold))
      using (Font bodyFont = new Font("Segoe UI", 9f, FontStyle.Regular))
      using (Font btnFont = new Font("Segoe UI", 8.5f, FontStyle.Bold))
      using (SolidBrush hdrBrush = new SolidBrush(accent))
      using (SolidBrush textBrush = new SolidBrush(Color.FromArgb(241, 245, 249))) {
        g.DrawString("SAFETY CONFIRM", hdrFont, hdrBrush, 14, 10);
        RectangleF bodyRect = new RectangleF(14, 30, this.Width - 28, 48);
        g.DrawString(_confirmSummary, bodyFont, textBrush, bodyRect);

        _cancelBtnRect = new Rectangle(14, this.Height - 40, 120, 28);
        _confirmBtnRect = new Rectangle(this.Width - 184, this.Height - 40, 170, 28);
        _stopBtnRect = Rectangle.Empty;

        using (SolidBrush cancelBg = new SolidBrush(Color.FromArgb(51, 65, 85)))
        using (SolidBrush confirmBg = new SolidBrush(armed ? Color.FromArgb(220, 38, 38) : Color.FromArgb(75, 85, 99)))
        using (SolidBrush btnFg = new SolidBrush(Color.White)) {
          g.FillRectangle(cancelBg, _cancelBtnRect);
          g.FillRectangle(confirmBg, _confirmBtnRect);
          StringFormat sf = new StringFormat();
          sf.Alignment = StringAlignment.Center;
          sf.LineAlignment = StringAlignment.Center;
          g.DrawString("Cancel (Esc)", btnFont, btnFg, _cancelBtnRect, sf);
          g.DrawString(armed ? "Confirm (Ctrl+Enter)" : "Arming...", btnFont, btnFg, _confirmBtnRect, sf);
        }
      }
      return;
    }

    // Standard floating pill layout
    using (SolidBrush dot = new SolidBrush(accent)) {
      g.FillEllipse(dot, 14, (this.Height - 10) / 2, 10, 10);
    }

    bool showStop = (_state == SkydiveCompanionState.Listening || _state == SkydiveCompanionState.Thinking || _state == SkydiveCompanionState.Acting);
    int textRight = showStop ? (this.Width - 68) : (this.Width - 14);

    using (Font stateFont = new Font("Segoe UI", 8f, FontStyle.Bold))
    using (Font msgFont = new Font("Segoe UI", 9f, FontStyle.Regular))
    using (SolidBrush stateBrush = new SolidBrush(accent))
    using (SolidBrush msgBrush = new SolidBrush(Color.FromArgb(241, 245, 249))) {
      string stateLabel = _state.ToString().ToUpperInvariant();
      g.DrawString(stateLabel, stateFont, stateBrush, 32, 6);
      RectangleF txtRc = new RectangleF(32, 20, Math.Max(40, textRight - 32), 18);
      StringFormat sf = new StringFormat();
      sf.Trimming = StringTrimming.EllipsisCharacter;
      sf.FormatFlags = StringFormatFlags.NoWrap;
      g.DrawString(_statusText ?? "", msgFont, msgBrush, txtRc, sf);
    }

    if (showStop) {
      _stopBtnRect = new Rectangle(this.Width - 62, 10, 50, 24);
      using (SolidBrush sb = new SolidBrush(Color.FromArgb(185, 28, 28)))
      using (SolidBrush fg = new SolidBrush(Color.White))
      using (Font bf = new Font("Segoe UI", 8f, FontStyle.Bold)) {
        g.FillRectangle(sb, _stopBtnRect);
        StringFormat sf = new StringFormat();
        sf.Alignment = StringAlignment.Center;
        sf.LineAlignment = StringAlignment.Center;
        g.DrawString("STOP", bf, fg, _stopBtnRect, sf);
      }
    } else {
      _stopBtnRect = Rectangle.Empty;
    }
  }

  protected override void Dispose(bool disposing) {
    if (disposing) {
      if (_idleTuckTimer != null) { try { _idleTuckTimer.Stop(); _idleTuckTimer.Dispose(); } catch {} }
      if (_settleRepaintTimer != null) { try { _settleRepaintTimer.Stop(); _settleRepaintTimer.Dispose(); } catch {} }
    }
    base.Dispose(disposing);
  }
}

// ============================================================================
// 10. SkydiveTrayIcon + SkydiveHotkeyWindow (TaskbarCreated + PostMessageW)
// ============================================================================
public static class SkydiveTrayIcon {
  [DllImport("user32.dll", CharSet = CharSet.Auto)]
  public static extern bool DestroyIcon(IntPtr handle);

  public static Icon CreateStatusIcon(Color accentColor, int sizePx) {
    int sz = Math.Max(16, Math.Min(64, sizePx));
    using (Bitmap bmp = new Bitmap(sz, sz, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.Transparent);
        using (SolidBrush outer = new SolidBrush(Color.FromArgb(255, 15, 23, 42)))
        using (SolidBrush inner = new SolidBrush(accentColor))
        using (Pen ring = new Pen(accentColor, Math.Max(1.5f, sz / 12f))) {
          g.FillEllipse(outer, 1, 1, sz - 2, sz - 2);
          g.DrawEllipse(ring, 2, 2, sz - 4, sz - 4);
          int pad = sz / 4;
          g.FillEllipse(inner, pad, pad, sz - pad * 2, sz - pad * 2);
        }
      }
      IntPtr hIcon = bmp.GetHicon();
      try {
        using (Icon tmp = Icon.FromHandle(hIcon)) {
          return (Icon)tmp.Clone();
        }
      } finally {
        DestroyIcon(hIcon);
      }
    }
  }

  public static void ReattachNotifyIcon(NotifyIcon icon) {
    if (icon == null) return;
    try {
      bool wasVisible = icon.Visible;
      icon.Visible = false;
      icon.Visible = wasVisible;
    } catch {}
  }
}

public sealed class SkydiveHotkeyWindow : NativeWindow, IDisposable {
  private const int WM_HOTKEY = 0x0312;
  private const uint WM_APP_ACTION = 0x8020;

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint RegisterWindowMessageW(string lpString);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  private readonly HashSet<int> _registeredIds = new HashSet<int>();
  private readonly ConcurrentQueue<Action> _uiActions = new ConcurrentQueue<Action>();
  private readonly uint _taskbarCreatedMsg;
  private bool _disposed = false;
  public volatile string LastUiError = "";

  public event Action<int> OnHotKeyPressed;
  public event Action OnTaskbarCreated;
  public event Action<uint, IntPtr, IntPtr> OnAppMessage;

  public SkydiveHotkeyWindow() {
    _taskbarCreatedMsg = RegisterWindowMessageW("TaskbarCreated");
    CreateParams cp = new CreateParams();
    cp.Caption = "SkydiveHotkeyWindow";
    // Must be a hidden top-level window (not HWND_MESSAGE) to receive TaskbarCreated broadcasts
    this.CreateHandle(cp);
  }

  public bool RegisterGlobalHotKey(int id, uint modifiers, uint vk) {
    if (this.Handle == IntPtr.Zero) return false;
    bool ok = RegisterHotKey(this.Handle, id, modifiers, vk);
    if (ok) {
      lock (_registeredIds) { _registeredIds.Add(id); }
    }
    return ok;
  }

  public bool UnregisterGlobalHotKey(int id) {
    if (this.Handle == IntPtr.Zero) return false;
    bool ok = UnregisterHotKey(this.Handle, id);
    lock (_registeredIds) { _registeredIds.Remove(id); }
    return ok;
  }

  public void UnregisterAllHotKeys() {
    if (this.Handle == IntPtr.Zero) return;
    int[] ids;
    lock (_registeredIds) {
      ids = new int[_registeredIds.Count];
      _registeredIds.CopyTo(ids);
      _registeredIds.Clear();
    }
    for (int i = 0; i < ids.Length; i++) {
      try { UnregisterHotKey(this.Handle, ids[i]); } catch {}
    }
  }

  public bool PostAppMessage(uint msg, IntPtr wParam, IntPtr lParam) {
    if (this.Handle == IntPtr.Zero) return false;
    return PostMessageW(this.Handle, msg, wParam, lParam);
  }

  public bool PostToUiThread(Action action) {
    if (action == null || this.Handle == IntPtr.Zero) return false;
    _uiActions.Enqueue(action);
    return PostMessageW(this.Handle, WM_APP_ACTION, IntPtr.Zero, IntPtr.Zero);
  }

  public void AttachAsGlobalUiDispatcher() {
    SkydiveExecutionState.SetUiDispatcher(delegate(Action a) {
      this.PostToUiThread(a);
    });
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_HOTKEY) {
      int id = m.WParam.ToInt32();
      Action<int> h = OnHotKeyPressed;
      if (h != null) h(id);
      return;
    }

    if (_taskbarCreatedMsg != 0 && (uint)m.Msg == _taskbarCreatedMsg) {
      Action tb = OnTaskbarCreated;
      if (tb != null) tb();
      return;
    }

    if ((uint)m.Msg == WM_APP_ACTION) {
      Action act;
      while (_uiActions.TryDequeue(out act)) {
        try {
          act();
        } catch (Exception ex) {
          LastUiError = ex.ToString();
        }
      }
      return;
    }

    if (m.Msg >= 0x8000 && m.Msg <= 0xBFFF) {
      Action<uint, IntPtr, IntPtr> am = OnAppMessage;
      if (am != null) am((uint)m.Msg, m.WParam, m.LParam);
      return;
    }

    base.WndProc(ref m);
  }

  public void Dispose() {
    if (_disposed) return;
    _disposed = true;
    SkydiveExecutionState.SetUiDispatcher(null);
    UnregisterAllHotKeys();
    if (this.Handle != IntPtr.Zero) {
      try { this.DestroyHandle(); } catch {}
    }
  }
}

// ============================================================================
// 11. SkydivePipeHelper - SID-scoped Windows Named Pipe client & security
// ============================================================================
public static class SkydivePipeHelper {
  private const int ERROR_PIPE_BUSY_HR = unchecked((int)0x800700E7);

  public static string GetCurrentUserSid() {
    using (WindowsIdentity id = WindowsIdentity.GetCurrent()) {
      if (id == null || id.User == null) throw new InvalidOperationException("Unable to resolve current Windows user SID.");
      return id.User.Value;
    }
  }

  public static string GetDefaultPipeName() {
    return "skydive-ipc-" + GetCurrentUserSid();
  }

  public static PipeSecurity CreateCurrentUserPipeSecurity() {
    using (WindowsIdentity id = WindowsIdentity.GetCurrent()) {
      if (id == null || id.User == null) throw new InvalidOperationException("Unable to resolve current Windows user SID.");
      PipeSecurity ps = new PipeSecurity();
      ps.AddAccessRule(new PipeAccessRule(id.User, PipeAccessRights.FullControl, AccessControlType.Allow));
      return ps;
    }
  }

  public static string SendPipeRequest(string pipeName, string jsonLine, int timeoutMs) {
    if (string.IsNullOrWhiteSpace(pipeName)) pipeName = GetDefaultPipeName();
    int totalTimeout = timeoutMs > 0 ? timeoutMs : 2000;
    string cleanName = pipeName.StartsWith(@"\\.\pipe\", StringComparison.OrdinalIgnoreCase)
      ? pipeName.Substring(9)
      : pipeName;

    Stopwatch sw = Stopwatch.StartNew();
    Exception lastError = null;

    while (sw.ElapsedMilliseconds < totalTimeout) {
      int remaining = Math.Max(10, totalTimeout - (int)sw.ElapsedMilliseconds);
      NamedPipeClientStream client = null;
      try {
        client = new NamedPipeClientStream(".", cleanName, PipeDirection.InOut, PipeOptions.None);
        client.Connect(Math.Min(remaining, 250));

        string payload = (jsonLine ?? "").Replace("\r", "").Replace("\n", "") + "\n";
        byte[] bytes = Encoding.UTF8.GetBytes(payload);
        client.Write(bytes, 0, bytes.Length);
        client.Flush();

        string responseLine = null;
        Exception readErr = null;
        ManualResetEvent readDone = new ManualResetEvent(false);

        ThreadPool.QueueUserWorkItem(delegate(object st) {
          try {
            using (StreamReader sr = new StreamReader(client, Encoding.UTF8, false, 4096, true)) {
              responseLine = sr.ReadLine();
            }
          } catch (Exception ex) {
            readErr = ex;
          } finally {
            try { readDone.Set(); } catch {}
          }
        });

        int waitLeft = Math.Max(50, totalTimeout - (int)sw.ElapsedMilliseconds);
        if (!readDone.WaitOne(waitLeft)) {
          try { client.Dispose(); } catch {}
          readDone.Dispose();
          throw new TimeoutException("Timed out waiting for named pipe response.");
        }
        readDone.Dispose();

        if (readErr != null) throw readErr;
        return responseLine ?? "";
      } catch (TimeoutException tex) {
        lastError = tex;
        Thread.Sleep(10);
      } catch (IOException ioex) {
        lastError = ioex;
        int hr = Marshal.GetHRForException(ioex);
        if (hr == ERROR_PIPE_BUSY_HR || (ioex.Message != null && ioex.Message.IndexOf("busy", StringComparison.OrdinalIgnoreCase) >= 0)) {
          Thread.Sleep(10);
          continue;
        }
        Thread.Sleep(15);
      } finally {
        if (client != null) {
          try { client.Dispose(); } catch {}
        }
      }
    }

    if (lastError != null) throw lastError;
    throw new TimeoutException("Timed out connecting to named pipe: " + cleanName);
  }
}
