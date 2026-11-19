
import cv2
import os

video_path = r"C:\Users\Nam\Desktop\gemini\2026-11-09\sonic06_part1.mp4"
cap = cv2.VideoCapture(video_path)
fps = cap.get(cv2.CAP_PROP_FPS)
print(f"FPS: {fps}")

timestamps = [25, 27, 28, 29, 30, 31, 32, 33, 34, 35]
os.makedirs("extracted_frames", exist_ok=True)

for t in timestamps:
    frame_no = int(t * fps)
    cap.set(cv2.CAP_PROP_POS_FRAMES, frame_no)
    ret, frame = cap.read()
    if ret:
        out_file = f"extracted_frames/frame_{t}s.png"
        cv2.imwrite(out_file, frame)
        print(f"Saved {out_file}")

cap.release()
