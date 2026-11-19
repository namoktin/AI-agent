
import cv2, os
vid_path = r"C:\Users\Nam\Desktop\gemini\2026-11-19\sonic06_part1.mp4"
cap = cv2.VideoCapture(vid_path)
fps = cap.get(cv2.CAP_PROP_FPS)
print(f"FPS: {fps}")
timestamps = [25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35]
os.makedirs(r"C:\Users\Nam\Desktop\gemini\2026-11-19\frames", exist_ok=True)
for t in timestamps:
    frame_idx = int(t * fps)
    cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
    ret, frame = cap.read()
    if ret:
        out_f = os.path.join(r"C:\Users\Nam\Desktop\gemini\2026-11-19\frames", f"frame_{t}s.png")
        cv2.imwrite(out_f, frame)
        print(f"Saved {out_f}")
cap.release()
