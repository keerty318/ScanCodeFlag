function handleClick(): void {
  console.log("clicked");
}

export default function Page() {
  return <button onClick={handleClick}>Go</button>;
}
