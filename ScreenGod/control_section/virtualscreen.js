document.addEventListener("DOMContentLoaded", () => {
  const video = document.getElementById("screen-video");

  navigator.mediaDevices
    .getDisplayMedia({
      audio: true,
      video: {
        frameRate: 5, //Change for performance ?
        width: { max: 1280 },
        height: { max: 720 },
      },
    })
    .then((stream) => {
      video.srcObject = stream;
      video.onloadedmetadata = () => video.play();
    })
    .catch((e) => console.error("Error capturing screen:", e));
});
