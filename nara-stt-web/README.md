# nara-stt-web — အသံ → စာ

Standalone web test app for Burmese speech-to-text: speak into the mic or
pick an audio file, get Burmese text back. Everything runs on the device.

- Engine: Nara SAR browser port (omniASR-CTC-300M INT8 + char 6-gram LM,
  CTC prefix beam search), copied unchanged from the verified
  `nara-sar-web` project, except ONNX Runtime Web 1.20.1 is loaded from
  the jsDelivr CDN instead of a local vendor folder.
- Model files (~450 MB) are fetched once at runtime from Hugging Face
  (YeeNyunn/nara-sar) and kept in Cache Storage; they are not in this repo.
- Live: https://nainelinoo14tpro-netizen.github.io/burmese-tts/nara-stt-web/
  (a folder inside the `burmese-tts` repo, whose GitHub Pages is enabled)

Speech-to-text: Nara SAR (YeeNyunn/nara-sar), Apache-2.0.
Base model: Meta omniASR-CTC-300M.
