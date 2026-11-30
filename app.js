const form = document.querySelector('form');
const video = document.querySelector('#video');
const button = form.querySelector('button');
const status = document.querySelector('#status');
const download = document.querySelector('#download');

async function request(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new Error('변환 서버에 연결할 수 없습니다. 서버가 실행 중인지 확인하세요.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  video.readOnly = true;
  download.hidden = true;
  status.hidden = false;
  delete status.dataset.error;
  status.textContent = '오디오를 추출해 M4A로 변환 중입니다.';

  try {
    const { id } = await request('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: video.value.trim() }),
    });
    let job;
    do {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      job = await request('/api/jobs/' + id);
    } while (job.state === 'working');

    if (job.state === 'failed') throw new Error(job.error);
    status.textContent = '변환이 완료되었습니다.';
    download.href = '/api/jobs/' + id + '/download';
    download.hidden = false;
  } catch (error) {
    status.dataset.error = '';
    status.textContent = error.message;
  } finally {
    button.disabled = false;
    video.readOnly = false;
  }
});
