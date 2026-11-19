
import cv2
import os

video_path = r"C:\Users\Nam\Desktop\gemini\2026-11-13\sonic06_part1.mp4"
cap = cv2.VideoCapture(video_path)
fps = 30.0

timestamps = [20, 22, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]
output_dir = r"C:\Users\Nam\Desktop\gemini\2026-11-13\extracted_frames"
os.makedirs(output_dir, exist_ok=True)

for t in timestamps:
    frame_idx = int(t * fps)
    cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
    ret, frame = cap.read()
    if ret:
        out_path = os.path.join(output_dir, f"frame_{t}s.png")
        cv2.imwrite(out_path, frame)
        print(f"Saved {out_path}")
    else:
        print(f"Failed to read frame at {t}s")
cap.release()
