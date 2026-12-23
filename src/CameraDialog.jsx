import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { matchDeviceLabels } from "./domain.js";
import { createOcrSession } from "./ocr.js";
import { normalizePhoto, validatePhotoMetadata } from "./photos.js";
import "./camera.css";
import QualityControl from "./QualityControl.jsx";

function errorMessage(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export default function CameraDialog({
  skidName,
  target,
  initialPhoto = null,
  devices = [],
  terminal = null,
  quality,
  qualityDisabled,
  readOnly = false,
  onQuality,
  onMatch,
  onManualEntry,
  onPhoto,
  onClose,
}) {
  const [mode, setMode] = useState(target ? "photo" : "scan");
  const [busy, setBusy] = useState(false);
  const [ocrProgress, setOcrProgress] = useState("");
  const [scanError, setScanError] = useState("");
  const [photoError, setPhotoError] = useState("");
  const [matches, setMatches] = useState([]);
  const [recognized, setRecognized] = useState("");
  const [preview, setPreview] = useState(null);
  const [savedMessage, setSavedMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const dialogRef = useRef(null);
  const scanCaptureRef = useRef(null);
  const scanInputRef = useRef(null);
  const photoCaptureRef = useRef(null);
  const photoInputRef = useRef(null);
  const ocrRef = useRef(null);
  const mountedRef = useRef(true);
  const runRef = useRef(0);
  const busyRef = useRef(false);
  const savingRef = useRef(false);
  const previewRef = useRef(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  useEffect(() => {
    if (!readOnly) return;
    // A revision can close on another inspector's device during capture/OCR.
    // Keep an existing preview available, but cancel work that could choose a
    // target or deliver evidence after this camera's editing scope is locked.
    runRef.current += 1;
    busyRef.current = false;
    ocrRef.current?.cancel();
    setBusy(false);
    setOcrProgress("");
  }, [readOnly]);

  useEffect(() => {
    mountedRef.current = true;
    ocrRef.current = createOcrSession((message) => {
      if (mountedRef.current && !readOnlyRef.current) {
        const percentage = Number.isFinite(message.progress)
          ? ` ${Math.round(message.progress * 100)}%`
          : "";
        setOcrProgress(`${message.status || "Reading label"}${percentage}`);
      }
    });
    return () => {
      mountedRef.current = false;
      runRef.current += 1;
      ocrRef.current?.dispose();
      ocrRef.current = null;
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    };
  }, []);

  useEffect(() => {
    if (target && mode === "scan" && recognized) setMode("photo");
  }, [target, recognized, mode]);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    dialog.querySelector("button")?.focus();
    return () => dialog.close();
  }, []);

  function closeDialog() {
    if (!mountedRef.current || savingRef.current) return;
    mountedRef.current = false;
    runRef.current += 1;
    ocrRef.current?.dispose();
    onClose();
  }

  function clearPreview() {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = null;
    setPreview(null);
    setPhotoError("");
  }

  function showPreview(blob, name) {
    validatePhotoMetadata(blob);
    clearPreview();
    const url = URL.createObjectURL(blob);
    previewRef.current = url;
    setPreview({ blob, name, url });
    setSavedMessage("");
  }

  async function readLabel(blob) {
    if (!mountedRef.current || readOnlyRef.current || busyRef.current) return;
    const run = ++runRef.current;
    busyRef.current = true;
    setBusy(true);
    setScanError("");
    setMatches([]);
    setRecognized("");
    setOcrProgress("Preparing image…");
    try {
      const image = await normalizePhoto(blob, "label.jpg");
      if (runRef.current !== run || !mountedRef.current || readOnlyRef.current) return;
      const text = await ocrRef.current.recognize(image.blob);
      if (runRef.current !== run || !mountedRef.current || readOnlyRef.current) return;
      const found = matchDeviceLabels(text, devices, terminal);
      if (!found.length) {
        setScanError(
          "No matching device. Try another photo or enter its name.",
        );
        return;
      }
      setMatches(found);
      const exactMatches = found.filter((item) => item.confidence === "exact");
      if (found.length === 1 && exactMatches.length === 1) {
        selectMatch(found[0]);
      }
    } catch (error) {
      if (
        runRef.current === run &&
        mountedRef.current &&
        error?.name !== "AbortError"
      ) {
        setScanError(
          errorMessage(
            error,
            "The label could not be read. Try another photo.",
          ),
        );
      }
    } finally {
      if (runRef.current === run && mountedRef.current) {
        busyRef.current = false;
        setBusy(false);
        setOcrProgress("");
      }
    }
  }

  function selectMatch(item) {
    if (!mountedRef.current || readOnlyRef.current) return;
    setRecognized(item.deviceId);
    setMatches([]);
    setScanError("");
    onMatch(item.deviceId);
    setMode("photo");
  }

  function cancelRead() {
    runRef.current += 1;
    busyRef.current = false;
    ocrRef.current?.cancel();
    setBusy(false);
    setOcrProgress("");
    setScanError("Label reading cancelled.");
  }

  // Keep the native capture picker tied directly to the user's gesture.
  function captureLabel() {
    if (!mountedRef.current || readOnlyRef.current || busyRef.current) return;
    scanCaptureRef.current?.click();
  }

  function capturePhoto() {
    if (!mountedRef.current || readOnlyRef.current || savingRef.current) return;
    photoCaptureRef.current?.click();
  }

  async function onScanFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file && mode === "scan") await readLabel(file);
  }

  useEffect(() => {
    if (initialPhoto) reviewPhoto(initialPhoto);
  }, [initialPhoto]);

  function onPhotoFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    reviewPhoto(file);
  }

  function reviewPhoto(file) {
    if (!file || mode !== "photo" || !mountedRef.current || readOnlyRef.current || savingRef.current) return;
    try {
      showPreview(file, file.name);
    } catch (error) {
      setPhotoError(errorMessage(error, "Choose another photo."));
    }
  }

  async function savePhoto() {
    if (!preview || readOnlyRef.current || savingRef.current || !target) return;
    savingRef.current = true;
    setSaving(true);
    setPhotoError("");
    try {
      const photo = await normalizePhoto(preview.blob, preview.name);
      if (!mountedRef.current || readOnlyRef.current) return;
      await onPhoto(photo);
      if (!mountedRef.current) return;
      clearPreview();
      setSavedMessage("Photo saved. You can take another.");
    } catch (error) {
      if (mountedRef.current)
        setPhotoError(
          errorMessage(error, "The photo could not be saved. Try again."),
        );
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className="camera-overlay"
      aria-labelledby="camera-title"
      onCancel={(event) => {
        event.preventDefault();
        closeDialog();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeDialog();
      }}
    >
      <section className="camera-dialog">
        <header className="camera-header">
          <div>
            <p className="camera-eyebrow">
              {skidName ? `Skid: ${skidName}` : "Camera"}
            </p>
            <h2 id="camera-title">
              {mode === "scan"
                ? "Scan a device label"
                : `Photo evidence: ${target?.title || target?.key || "device"}`}
            </h2>
          </div>
          <button
            type="button"
            className="camera-close"
            onClick={closeDialog}
            aria-label="Close camera"
            disabled={saving}
          >
            ×
          </button>
        </header>

        <div className="camera-body">
          {readOnly && <p className="camera-error" role="status">This report revision is locked or has changed. Your photo preview is kept here. Close the camera and open the current draft to continue.</p>}
          {target && (target.kind === "device" || target.kind === "terminal") && (
            <nav className="camera-tabs" aria-label="Camera task">
              <button
                type="button"
                className={mode === "scan" ? "is-active" : ""}
                onClick={() => {
                  setMode("scan");
                  setRecognized("");
                  clearPreview();
                }}
                disabled={saving || readOnly}
              >
                Change device
              </button>
              <button
                type="button"
                className={mode === "photo" ? "is-active" : ""}
                onClick={() => setMode("photo")}
              >
                Photo evidence
              </button>
            </nav>
          )}
          {mode === "photo" && target && (
            <section className="camera-quality">
              <h3>Quality</h3>
              <QualityControl
                key={target.key}
                name={target.title}
                value={quality}
                disabled={qualityDisabled || saving || readOnly}
                onChange={(value) => { if (!readOnlyRef.current) return onQuality(value); }}
              />
            </section>
          )}
          <p className="camera-hint">
            {mode === "scan"
              ? "Photograph the label using your device camera, or choose an existing image."
              : "Take a photo using your device camera, then review and save it here."}
          </p>

          {mode === "scan" ? (
            <div className="camera-task">
              <div className="camera-actions">
                <button
                  type="button"
                  className="camera-primary"
                  onClick={captureLabel}
                  disabled={busy || readOnly}
                >
                  Photograph label
                </button>
                <button
                  type="button"
                  onClick={() => scanInputRef.current?.click()}
                  disabled={busy || readOnly}
                >
                  Choose label photo
                </button>
                <button type="button" disabled={readOnly}
                  onClick={() => { if (!readOnlyRef.current) onManualEntry(); }}>
                  Enter device name
                </button>
                {busy && (
                  <button type="button" onClick={cancelRead}>
                    Cancel reading
                  </button>
                )}
                <input
                  ref={scanCaptureRef}
                  className="camera-hidden-input"
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={onScanFile}
                  disabled={busy || readOnly}
                  aria-label="Capture label with device camera"
                />
                <input
                  ref={scanInputRef}
                  className="camera-hidden-input"
                  type="file"
                  accept="image/*"
                  onChange={onScanFile}
                  disabled={busy || readOnly}
                  aria-label="Choose label photo"
                />
              </div>
              {busy && (
                <p className="camera-progress" role="status">
                  {ocrProgress || "Reading label…"}
                </p>
              )}
              {scanError && (
                <p className="camera-error" role="alert">
                  {scanError}
                </p>
              )}
              {matches.length > 0 && (
                <div className="camera-results">
                  <h3>Choose the matching device</h3>
                  <div className="camera-result-list">
                    {matches.map((item) => (
                      <button
                        type="button"
                        key={item.deviceId}
                        onClick={() => selectMatch(item)}
                        disabled={readOnly}
                      >
                        <strong>{item.deviceId}</strong>
                        <span>
                          {item.confidence === "exact"
                            ? "Exact match"
                            : "Possible match"}{" "}
                          · {item.matchedText}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="camera-task">
              <div className="camera-actions">
                <button
                  type="button"
                  className="camera-primary"
                  onClick={capturePhoto}
                  disabled={saving || readOnly}
                >
                  Take photo
                </button>
                <button
                  type="button"
                  onClick={() => photoInputRef.current?.click()}
                  disabled={saving || readOnly}
                >
                  Choose photo
                </button>
                <input
                  ref={photoCaptureRef}
                  className="camera-hidden-input"
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={onPhotoFile}
                  disabled={saving || readOnly}
                  aria-label="Capture evidence with device camera"
                />
                <input
                  ref={photoInputRef}
                  className="camera-hidden-input"
                  type="file"
                  accept="image/*"
                  onChange={onPhotoFile}
                  disabled={saving || readOnly}
                  aria-label="Choose evidence photo"
                />
              </div>
              {preview && (
                <div className="camera-preview">
                  <img src={preview.url} alt="Evidence photo to save" />
                  <div className="camera-actions">
                    <button
                      type="button"
                      className="camera-primary"
                      onClick={savePhoto}
                      disabled={saving || readOnly}
                    >
                      {saving ? "Saving photo…" : "Save photo"}
                    </button>
                    <button
                      type="button"
                      onClick={capturePhoto}
                      disabled={saving || readOnly}
                    >
                      Retake
                    </button>
                    <button type="button" onClick={clearPreview} disabled={saving || readOnly}>
                      Discard preview
                    </button>
                  </div>
                </div>
              )}
              {savedMessage && (
                <p className="camera-success" role="status">
                  {savedMessage}
                </p>
              )}
              {photoError && (
                <p className="camera-error" role="alert">
                  {photoError}
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </dialog>,
    document.body,
  );
}
